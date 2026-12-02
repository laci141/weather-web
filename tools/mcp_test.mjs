// Tests for functions/mcp.js. Run: node.exe --test tools/mcp_test.mjs
// The real onRequest runs; only globalThis.fetch (Open-Meteo) is faked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// functions/mcp.js is written for Cloudflare Pages (ES module syntax, no
// package.json), so Node may refuse to load it as a module. Load an exact copy
// under a .mjs name instead: the code under test is byte for byte the same.
const source = readFileSync(fileURLToPath(new URL('../functions/mcp.js', import.meta.url)), 'utf8');
const copyDir = mkdtempSync(join(tmpdir(), 'mcp-test-'));
const copyPath = join(copyDir, 'mcp.mjs');
writeFileSync(copyPath, source);
const { onRequest, ipAllowed, resetRateLimit } = await import(pathToFileURL(copyPath).href);
test.after(() => rmSync(copyDir, { recursive: true, force: true }));

const GOOD_IP = '160.79.104.7';
const realFetch = globalThis.fetch;
let calls = [];

function fakeFetch(handler) {
  calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const out = handler(String(url));
    return new Response(JSON.stringify(out.body), { status: out.status || 200 });
  };
}

test.beforeEach(() => {
  resetRateLimit();
  calls = [];
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

async function post(body, ip = GOOD_IP, raw = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (ip) headers['CF-Connecting-IP'] = ip;
  const request = new Request('https://weather-web.pages.dev/mcp', {
    method: 'POST', headers, body: raw ? body : JSON.stringify(body),
  });
  return onRequest({ request });
}

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const call = (name, args) => rpc('tools/call', { name, arguments: args });
async function toolText(res) {
  const j = await res.json();
  return { j, text: j.result.content[0].text, isError: j.result.isError === true };
}

const GEO = { results: [{ name: 'Oradea', admin1: 'Bihor', country: 'Romania', latitude: 47.05, longitude: 21.93, timezone: 'Europe/Bucharest', elevation: 126, population: 183000 }] };

// ---- access ----

test('ipAllowed: inside, edges and outside 160.79.104.0/21', () => {
  assert.equal(ipAllowed('160.79.104.0'), true);
  assert.equal(ipAllowed('160.79.111.255'), true);
  assert.equal(ipAllowed('160.79.103.255'), false);
  assert.equal(ipAllowed('160.79.112.0'), false);
  assert.equal(ipAllowed('160.79.104.256'), false);
  assert.equal(ipAllowed('8.8.8.8'), false);
  assert.equal(ipAllowed(null), false);
  assert.equal(ipAllowed('::1'), false);
});

test('GET is 405, missing or foreign IP is 403', async () => {
  const get = await onRequest({ request: new Request('https://x/mcp', { method: 'GET' }) });
  assert.equal(get.status, 405);
  assert.equal((await post(rpc('ping'), null)).status, 403);
  assert.equal((await post(rpc('ping'), '8.8.8.8')).status, 403);
});

test('call limit: the 41st call inside the window gets 429', async () => {
  for (let i = 0; i < 40; i++) assert.equal((await post(rpc('ping', {}, i))).status, 200);
  const res = await post(rpc('ping'));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '10');
});

test('oversized body is 413, broken JSON is -32700', async () => {
  assert.equal((await post('x'.repeat(100001), GOOD_IP, true)).status, 413);
  const res = await post('{nope', GOOD_IP, true);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32700);
});

// ---- protocol ----

test('initialize echoes a known version, falls back to the latest otherwise', async () => {
  let r = await (await post(rpc('initialize', { protocolVersion: '2025-06-18' }))).json();
  assert.equal(r.result.protocolVersion, '2025-06-18');
  assert.deepEqual(r.result.capabilities, { tools: {} });
  r = await (await post(rpc('initialize', { protocolVersion: '1999-01-01' }))).json();
  assert.equal(r.result.protocolVersion, '2025-11-25');
});

test('notification gets 202 and no body; unknown method is -32601', async () => {
  const n = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(n.status, 202);
  assert.equal(await n.text(), '');
  const u = await (await post(rpc('nope'))).json();
  assert.equal(u.error.code, -32601);
});

test('tools/list names the three tools; every field enum matches the allow-list', async () => {
  const r = await (await post(rpc('tools/list'))).json();
  assert.deepEqual(r.result.tools.map((t) => t.name), ['find_location', 'current_weather', 'daily_history']);
  const hist = r.result.tools.find((t) => t.name === 'daily_history');
  assert.equal(hist.inputSchema.properties.fields.items.enum.length, 19);
});

test('batch: notifications are dropped, replies keep their ids; empty batch is rejected', async () => {
  const res = await post([rpc('ping', {}, 'a'), { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('tools/list', {}, 'b')]);
  const j = await res.json();
  assert.deepEqual(j.map((x) => x.id), ['a', 'b']);
  assert.equal((await post([])).status, 400);
});

test('unknown tool and non-object arguments are -32602', async () => {
  assert.equal((await (await post(call('nope', {}))).json()).error.code, -32602);
  assert.equal((await (await post(call('toString', {}))).json()).error.code, -32602);
  assert.equal((await (await post(rpc('tools/call', { name: 'find_location', arguments: [1] }))).json()).error.code, -32602);
});

// ---- find_location ----

test('find_location returns places and a notice first line', async () => {
  fakeFetch(() => ({ body: GEO }));
  const { text, isError } = await toolText(await post(call('find_location', { query: 'Oradea' })));
  assert.equal(isError, false);
  assert.ok(text.startsWith('✅ 1 place(s) found'));
  assert.ok(text.includes('"latitude":47.05'));
  assert.match(calls[0], /count=5/);
});

test('find_location: empty result is an info notice, blank query is an error', async () => {
  fakeFetch(() => ({ body: {} }));
  let t = await toolText(await post(call('find_location', { query: 'zzzz' })));
  assert.ok(t.text.startsWith('ℹ️ NO PLACE FOUND'));
  t = await toolText(await post(call('find_location', { query: '   ' })));
  assert.equal(t.isError, true);
  assert.equal(calls.length, 1);
});

// ---- current_weather ----

test('current_weather by city: geocodes first, then asks the forecast API once', async () => {
  fakeFetch((url) => (url.includes('geocoding')
    ? { body: GEO }
    : { body: { timezone: 'Europe/Bucharest', current: { temperature_2m: 3.1 }, current_units: {}, daily: { time: ['2026-12-02'] }, daily_units: {} } }));
  const { text, isError } = await toolText(await post(call('current_weather', { city: 'Oradea' })));
  assert.equal(isError, false);
  assert.ok(text.startsWith('✅ Current weather for Oradea, Bihor, Romania'));
  assert.equal(calls.length, 2);
  assert.match(calls[1], /temperature_unit=celsius/);
});

test('current_weather: imperial units, and a bad units value is refused before any fetch', async () => {
  fakeFetch((url) => ({ body: { current: {}, daily: {} } }));
  await post(call('current_weather', { latitude: 47, longitude: 21, units: 'imperial' }));
  assert.match(calls[0], /temperature_unit=fahrenheit/);
  assert.match(calls[0], /wind_speed_unit=mph/);
  calls = [];
  const t = await toolText(await post(call('current_weather', { latitude: 47, longitude: 21, units: 'kelvin' })));
  assert.equal(t.isError, true);
  assert.equal(calls.length, 0);
});

test('location input: numeric strings, null and out-of-range values are refused', async () => {
  fakeFetch(() => ({ body: {} }));
  for (const args of [
    { latitude: '47', longitude: 21 },
    { latitude: null, longitude: 21 },
    { latitude: 47 },
    { latitude: 91, longitude: 0 },
    { latitude: 0, longitude: 181 },
    {},
  ]) {
    const t = await toolText(await post(call('current_weather', args)));
    assert.equal(t.isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test('ambiguous city: the notice says which place was used', async () => {
  const two = { results: [...GEO.results, { name: 'Oradea', country: 'Elsewhere', latitude: 1, longitude: 2 }] };
  fakeFetch((url) => (url.includes('geocoding') ? { body: two } : { body: { current: {}, daily: {} } }));
  const { text } = await toolText(await post(call('current_weather', { city: 'Oradea' })));
  assert.ok(text.includes('matches several places; used Oradea, Bihor, Romania'));
});

// ---- daily_history ----

function archiveBody(times, daily) {
  return { timezone: 'Europe/Bucharest', daily_units: {}, daily: { time: times, ...daily } };
}

test('daily_history short range: one row per day, only the asked field is requested', async () => {
  fakeFetch(() => ({ body: archiveBody(['2025-01-01', '2025-01-02'], { temperature_2m_mean: [1.5, 2.5] }) }));
  const { text, isError } = await toolText(await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '2025-01-01', end_date: '2025-01-02', fields: ['temperature_2m_mean'],
  })));
  assert.equal(isError, false);
  assert.ok(text.startsWith('✅ DAILY ROWS'));
  assert.ok(text.includes('"columns":["date","temperature_2m_mean"]'));
  assert.ok(text.includes('["2025-01-01",1.5]'));
  assert.match(calls[0], /daily=temperature_2m_mean&/);
});

test('daily_history long range: monthly aggregation rules are exact', async () => {
  // Jan: 31 days, Feb: 28 days, Mar: 31 days of 2025 = 90 days is below 92, so use 2025-01-01..2025-04-30 (120 days)
  const times = [];
  const t = [];
  const p = [];
  const mx = [];
  const mn = [];
  const wd = [];
  for (let d = Date.UTC(2025, 0, 1); d <= Date.UTC(2025, 3, 30); d += 86400000) {
    const iso = new Date(d).toISOString().slice(0, 10);
    times.push(iso);
    t.push(10);
    p.push(iso.startsWith('2025-01') ? 2 : 0);
    mx.push(iso === '2025-02-10' ? 30 : 20);
    mn.push(iso === '2025-02-11' ? -5 : 0);
    wd.push(iso.startsWith('2025-01') && Number(iso.slice(8)) % 2 ? 350 : 10);
  }
  fakeFetch(() => ({ body: archiveBody(times, {
    temperature_2m_mean: t, precipitation_sum: p, temperature_2m_max: mx, temperature_2m_min: mn, wind_direction_10m_dominant: wd,
  }) }));
  const res = await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '2025-01-01', end_date: '2025-04-30',
    fields: ['temperature_2m_mean', 'precipitation_sum', 'temperature_2m_max', 'temperature_2m_min'],
  }));
  const { text } = await toolText(res);
  assert.ok(text.startsWith('✅ MONTHLY AGGREGATES'));
  const data = JSON.parse(text.split('\n').pop());
  assert.deepEqual(data.columns, ['month', 'days', 'temperature_2m_mean', 'precipitation_sum', 'temperature_2m_max', 'temperature_2m_min']);
  assert.deepEqual(data.rows[0], ['2025-01', 31, 10, 62, 20, 0]); // precip SUM = 31 x 2
  assert.deepEqual(data.rows[1], ['2025-02', 28, 10, 0, 30, -5]); // max of maxima, min of minima
  assert.equal(data.rows.length, 4);
});

test('circular mean of wind direction: 350 and 10 average to 0', async () => {
  const times = [];
  const wd = [];
  for (let d = Date.UTC(2025, 0, 1), i = 0; d <= Date.UTC(2025, 3, 30); d += 86400000, i++) {
    times.push(new Date(d).toISOString().slice(0, 10));
    wd.push(i % 2 ? 350 : 10);
  }
  fakeFetch(() => ({ body: archiveBody(times, { wind_direction_10m_dominant: wd }) }));
  const { text } = await toolText(await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '2025-01-01', end_date: '2025-04-30', fields: ['wind_direction_10m_dominant'],
  })));
  const data = JSON.parse(text.split('\n').pop());
  // 120 days alternate 10/350; Jan has 16 x 10 and 15 x 350 -> close to 0 (mod 360)
  assert.ok(data.rows[0][2] === 0 || data.rows[0][2] === 359 || data.rows[0][2] === 1, String(data.rows[0][2]));
});

test('size cap: 1 field x 80 years passes, 2 fields x 80 years is refused before any fetch', async () => {
  fakeFetch(() => ({ body: archiveBody(['1946-01-01'], { temperature_2m_mean: [1] }) }));
  let t = await toolText(await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '1946-01-01', end_date: '2025-12-31', fields: ['temperature_2m_mean'],
  })));
  assert.equal(t.isError, false);
  calls = [];
  t = await toolText(await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '1946-01-01', end_date: '2025-12-31', fields: ['temperature_2m_mean', 'precipitation_sum'],
  })));
  assert.equal(t.isError, true);
  assert.ok(t.text.includes('too large'));
  assert.equal(calls.length, 0);
});

test('field allow-list: an unknown field never reaches the upstream URL', async () => {
  fakeFetch(() => ({ body: archiveBody(['2025-01-01'], { temperature_2m_mean: [1] }) }));
  const t = await toolText(await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '2025-01-01', end_date: '2025-01-01', fields: ['temperature_2m_mean', 'x&latitude=1'],
  })));
  assert.equal(t.isError, true);
  assert.equal(calls.length, 0);
});

test('date checks: bad format, impossible date, before 1940, reversed, future', async () => {
  fakeFetch(() => ({ body: {} }));
  const base = { latitude: 47, longitude: 21 };
  for (const [s, e] of [
    ['2025-1-1', '2025-01-02'],
    ['2025-02-31', '2025-03-01'],
    ['1939-12-31', '2000-01-01'],
    ['2025-02-02', '2025-02-01'],
    ['2025-01-01', '2999-01-01'],
  ]) {
    const t = await toolText(await post(call('daily_history', { ...base, start_date: s, end_date: e })));
    assert.equal(t.isError, true, `${s} ${e}`);
  }
  assert.equal(calls.length, 0);
});

test('pre-1979 range carries the ERA5 notice; a 2000+ range does not', async () => {
  fakeFetch(() => ({ body: archiveBody(['1950-01-01'], { temperature_2m_max: [1], temperature_2m_min: [0], precipitation_sum: [0] }) }));
  let { text } = await toolText(await post(call('daily_history', { latitude: 47, longitude: 21, start_date: '1950-01-01', end_date: '1950-01-01' })));
  assert.ok(text.includes('Before 1979'));
  fakeFetch(() => ({ body: archiveBody(['2000-01-01'], { temperature_2m_max: [1], temperature_2m_min: [0], precipitation_sum: [0] }) }));
  ({ text } = await toolText(await post(call('daily_history', { latitude: 47, longitude: 21, start_date: '2000-01-01', end_date: '2000-01-01' }))));
  assert.ok(!text.includes('Before 1979'));
});

test('null values are reported, not hidden', async () => {
  fakeFetch(() => ({ body: archiveBody(['2025-01-01', '2025-01-02'], { temperature_2m_mean: [1, null] }) }));
  const { text } = await toolText(await post(call('daily_history', {
    latitude: 47, longitude: 21, start_date: '2025-01-01', end_date: '2025-01-02', fields: ['temperature_2m_mean'],
  })));
  assert.ok(text.includes('Some values are null'));
});

// ---- upstream failures ----

test('upstream 500, 429, 200-with-error and unreachable all become tool errors, never a crash', async () => {
  for (const [out, needle] of [
    [{ status: 500, body: {} }, 'error 500'],
    [{ status: 429, body: {} }, 'rate limit'],
    [{ body: { error: true, reason: 'bad parameter' } }, 'bad parameter'],
  ]) {
    fakeFetch(() => out);
    const t = await toolText(await post(call('current_weather', { latitude: 47, longitude: 21 })));
    assert.equal(t.isError, true);
    assert.ok(t.text.includes(needle), t.text);
  }
  globalThis.fetch = async () => { throw new Error('boom'); };
  const t = await toolText(await post(call('current_weather', { latitude: 47, longitude: 21 })));
  assert.equal(t.isError, true);
  assert.ok(t.text.includes('unreachable'));
  assert.ok(!t.text.includes('boom'));
});
