// Cloudflare Pages Function — remote MCP server at /mcp (read-only).
//
// Stateless JSON-RPC 2.0 over Streamable HTTP: every POST is answered on its
// own, no session, no Durable Object, no npm dependency. Works with 2025-era
// clients (initialize first) and with the stateless 2026-07-28 shape (any
// method on its own).
//
// Access: only Anthropic's published range 160.79.104.0/21 may call it
// (CF-Connecting-IP). On top of that a small per-isolate call limit applies;
// that limit is best effort only, each Cloudflare isolate counts on its own.
//
// Cost control (Workers Free = 10 ms CPU per request): a tool asks Open-Meteo
// for as few fields as it can, and a request is refused when fields x days
// would exceed MAX_POINTS.

const SERVER_INFO = { name: 'weather-web', version: '2026.12.02' };
const LATEST_VERSION = '2025-11-25';
const KNOWN_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'];

const ARCHIVE_BASE = 'https://archive-api.open-meteo.com/v1/archive';
const FORECAST_BASE = 'https://api.open-meteo.com/v1/forecast';
const GEOCODING_BASE = 'https://geocoding-api.open-meteo.com/v1/search';

const MAX_BODY = 100000; // bytes of request JSON
const MAX_BATCH = 10;
const MAX_POINTS = 32000; // fields x days per daily_history request
const MAX_OUT = 60000; // characters of tool output
const RAW_MAX_DAYS = 92; // longer ranges come back as monthly aggregates
const ARCHIVE_START = '1940-01-01';
const ERA5_BOUNDARY = '1979-01-01';
const WINDOW_MS = 10000;
const MAX_CALLS = 40;

const DAILY_FIELDS = [
  'temperature_2m_max', 'temperature_2m_min', 'temperature_2m_mean',
  'apparent_temperature_max', 'apparent_temperature_min',
  'relative_humidity_2m_max', 'relative_humidity_2m_min',
  'dew_point_2m_max', 'dew_point_2m_min',
  'precipitation_sum', 'rain_sum', 'snowfall_sum',
  'surface_pressure_mean', 'cloud_cover_mean',
  'wind_speed_10m_max', 'wind_gusts_10m_max', 'wind_direction_10m_dominant',
  'sunshine_duration', 'shortwave_radiation_sum',
];
const DAILY_SET = new Set(DAILY_FIELDS);
const DEFAULT_FIELDS = ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum'];
const SUM_FIELDS = new Set(['precipitation_sum', 'rain_sum', 'snowfall_sum', 'sunshine_duration', 'shortwave_radiation_sum']);

// A problem the caller can fix; its message is shown to the model as is.
class UserError extends Error {}

// ---------------------------------------------------------------- access ---

// Anthropic's range 160.79.104.0/21 = third octet 104..111.
export function ipAllowed(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  return o[0] === 160 && o[1] === 79 && o[2] >= 104 && o[2] <= 111;
}

let stamps = [];
export function resetRateLimit() {
  stamps = [];
}
function rateOk(now = Date.now()) {
  stamps = stamps.filter((t) => now - t < WINDOW_MS);
  if (stamps.length >= MAX_CALLS) return false;
  stamps.push(now);
  return true;
}

// -------------------------------------------------------------- upstream ---

const UPSTREAM_TIMEOUT_MS = 8000;
const ARCHIVE_TIMEOUT_MS = 25000; // long ERA5 ranges are slow: an 80-year request hit the old 8 s limit

async function upstream(url, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  let resp;
  try {
    resp = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      throw new UserError(`weather API timed out after ${timeoutMs / 1000} s, retry once or ask for a shorter range`);
    }
    throw new UserError('weather API unreachable, retry shortly');
  }
  const body = await resp.text();
  if (resp.status === 429) throw new UserError('weather API rate limit, retry in a minute');
  if (resp.status >= 400) throw new UserError(`weather API error ${resp.status}`);
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new UserError('invalid response from weather API');
  }
  // Open-Meteo reports parameter errors as HTTP 200 with {"error":true,...}.
  if (data && data.error) throw new UserError(String(data.reason || 'weather API error').slice(0, 200));
  return data;
}

async function geocode(query, count) {
  const p = new URLSearchParams({ name: query, count: String(count), language: 'en', format: 'json' });
  const data = await upstream(`${GEOCODING_BASE}?${p}`);
  return (data.results || []).map((r) => ({
    name: r.name,
    country: r.country || null,
    admin1: r.admin1 || null,
    latitude: r.latitude,
    longitude: r.longitude,
    timezone: r.timezone || null,
    elevation_m: r.elevation ?? null,
    population: r.population ?? null,
  }));
}

const placeLabel = (r) => [r.name, r.admin1, r.country].filter(Boolean).join(', ');

// city OR latitude+longitude -> { lat, lon, label, note }
async function resolveLocation(args) {
  if (args.latitude !== undefined || args.longitude !== undefined) {
    const { latitude: lat, longitude: lon } = args;
    if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)
      || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      throw new UserError('latitude must be a number in -90..90 and longitude a number in -180..180');
    }
    return { lat, lon, label: `${lat.toFixed(4)}, ${lon.toFixed(4)}`, note: null };
  }
  const q = typeof args.city === 'string' ? args.city.trim() : '';
  if (!q || q.length > 100) throw new UserError('give city (1-100 characters) or both latitude and longitude');
  const found = await geocode(q, 3);
  if (!found.length) throw new UserError(`no place found for "${q}"`);
  const r = found[0];
  const label = placeLabel(r);
  const note = found.length > 1
    ? `ℹ️ "${q}" matches several places; used ${label}. Pass latitude and longitude (see find_location) to choose another.`
    : null;
  return { lat: r.latitude, lon: r.longitude, label, note };
}

function unitParams(units) {
  if (units === 'imperial') return { temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch' };
  return { temperature_unit: 'celsius', wind_speed_unit: 'kmh', precipitation_unit: 'mm' };
}

function checkUnits(units) {
  if (units !== undefined && units !== 'metric' && units !== 'imperial') {
    throw new UserError('units must be "metric" or "imperial"');
  }
}

// ----------------------------------------------------------------- dates ---

function parseDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  if (new Date(t).toISOString().slice(0, 10) !== s) return null; // e.g. 2025-02-31
  return t;
}

// ----------------------------------------------------------- aggregation ---

const round2 = (x) => Math.round(x * 100) / 100;

function reduceValues(field, vals) {
  if (!vals.length) return null;
  if (SUM_FIELDS.has(field)) return round2(vals.reduce((a, b) => a + b, 0));
  if (field.endsWith('_max')) return round2(Math.max(...vals));
  if (field.endsWith('_min')) return round2(Math.min(...vals));
  if (field === 'wind_direction_10m_dominant') {
    // circular mean: 350 and 10 degrees average to 0, not 180
    const rad = Math.PI / 180;
    const s = vals.reduce((a, v) => a + Math.sin(v * rad), 0) / vals.length;
    const c = vals.reduce((a, v) => a + Math.cos(v * rad), 0) / vals.length;
    return Math.round(((Math.atan2(s, c) / rad) + 360) % 360);
  }
  return round2(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function aggregateMonthly(times, series, fields) {
  const groups = new Map();
  times.forEach((t, i) => {
    const key = t.slice(0, 7);
    let g = groups.get(key);
    if (!g) {
      g = { days: 0, vals: fields.map(() => []) };
      groups.set(key, g);
    }
    g.days += 1;
    fields.forEach((f, j) => {
      const v = series[f] ? series[f][i] : null;
      if (typeof v === 'number') g.vals[j].push(v);
    });
  });
  return [...groups.entries()].map(([month, g]) => [month, g.days, ...fields.map((f, j) => reduceValues(f, g.vals[j]))]);
}

// ----------------------------------------------------------------- tools ---

const LOCATION_PROPS = {
  city: { type: 'string', description: 'Place name, e.g. "Oradea". Alternative to latitude/longitude.' },
  latitude: { type: 'number', description: 'Latitude -90..90 (use together with longitude).' },
  longitude: { type: 'number', description: 'Longitude -180..180 (use together with latitude).' },
};
const UNITS_PROP = {
  type: 'string', enum: ['metric', 'imperial'],
  description: 'metric = °C, km/h, mm (default); imperial = °F, mph, inch.',
};

const TOOLS = [
  {
    name: 'find_location',
    description: 'Look up places by name (Open-Meteo geocoding). Returns up to 5 matches with latitude, longitude and timezone. Use it to pick the right place when a name is ambiguous.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Place name, 1-100 characters.' } },
      required: ['query'],
    },
  },
  {
    name: 'current_weather',
    description: 'Current conditions (temperature, apparent temperature, humidity, precipitation, wind) plus a 7-day daily outlook for a place.',
    inputSchema: { type: 'object', properties: { ...LOCATION_PROPS, units: UNITS_PROP } },
  },
  {
    name: 'daily_history',
    description: `Daily weather history from 1940 (ERA5 reanalysis, not a station record). Ranges up to ${RAW_MAX_DAYS} days return one row per day; longer ranges return monthly aggregates (sums for precipitation, max of daily maxima, min of daily minima, mean otherwise). Requests are limited to ${MAX_POINTS} values (fields x days): ask for few fields when the range is long. Before 1979 the data is less reliable, and precipitation is the weaker variable.`,
    inputSchema: {
      type: 'object',
      properties: {
        ...LOCATION_PROPS,
        start_date: { type: 'string', description: 'YYYY-MM-DD, not before 1940-01-01.' },
        end_date: { type: 'string', description: 'YYYY-MM-DD, not in the future.' },
        fields: {
          type: 'array', items: { type: 'string', enum: DAILY_FIELDS }, minItems: 1, maxItems: 4,
          description: `Daily fields, default ${DEFAULT_FIELDS.join(', ')}.`,
        },
        units: UNITS_PROP,
      },
      required: ['start_date', 'end_date'],
    },
  },
];

const text = (lines, data) => ({ content: [{ type: 'text', text: `${lines.filter(Boolean).join('\n')}\n${JSON.stringify(data)}` }] });
const toolError = (message) => ({ isError: true, content: [{ type: 'text', text: `❌ ${message}` }] });

async function toolFindLocation(args) {
  const q = typeof args.query === 'string' ? args.query.trim() : '';
  if (!q || q.length > 100) throw new UserError('query must be 1-100 characters');
  const results = await geocode(q, 5);
  if (!results.length) return text([`ℹ️ NO PLACE FOUND for "${q}".`], { results: [] });
  return text([`✅ ${results.length} place(s) found for "${q}".`], { results });
}

async function toolCurrentWeather(args) {
  checkUnits(args.units);
  const loc = await resolveLocation(args);
  const p = new URLSearchParams({
    latitude: loc.lat.toFixed(6),
    longitude: loc.lon.toFixed(6),
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,wind_speed_10m',
    daily: 'temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max',
    forecast_days: '7',
    timezone: 'auto',
    ...unitParams(args.units),
  });
  const d = await upstream(`${FORECAST_BASE}?${p}`);
  return text([`✅ Current weather for ${loc.label}.`, loc.note], {
    location: { label: loc.label, latitude: loc.lat, longitude: loc.lon, timezone: d.timezone || null },
    current: d.current || null,
    current_units: d.current_units || null,
    daily: d.daily || null,
    daily_units: d.daily_units || null,
  });
}

async function toolDailyHistory(args) {
  checkUnits(args.units);
  const s = parseDate(args.start_date);
  const e = parseDate(args.end_date);
  if (s === null || e === null) throw new UserError('start_date and end_date must be real dates in YYYY-MM-DD form');
  if (s < Date.parse(`${ARCHIVE_START}T00:00:00Z`)) throw new UserError(`start_date must not be before ${ARCHIVE_START}`);
  if (e < s) throw new UserError('end_date must not be before start_date');
  if (args.end_date > new Date().toISOString().slice(0, 10)) throw new UserError('end_date must not be in the future');

  let fields = DEFAULT_FIELDS;
  if (args.fields !== undefined) {
    if (!Array.isArray(args.fields) || !args.fields.length || args.fields.length > 4) {
      throw new UserError('fields must be a list of 1-4 daily field names');
    }
    const bad = args.fields.filter((f) => !DAILY_SET.has(f));
    if (bad.length) throw new UserError(`unknown field(s): ${bad.map((b) => String(b).slice(0, 40)).join(', ')}`);
    fields = [...new Set(args.fields)];
  }

  const days = Math.round((e - s) / 86400000) + 1;
  if (days * fields.length > MAX_POINTS) {
    throw new UserError(`too large: ${fields.length} field(s) x ${days} days = ${days * fields.length} values, limit ${MAX_POINTS}. Ask for fewer fields or a shorter range.`);
  }

  const loc = await resolveLocation(args);
  const p = new URLSearchParams({
    latitude: loc.lat.toFixed(6),
    longitude: loc.lon.toFixed(6),
    start_date: args.start_date,
    end_date: args.end_date,
    daily: fields.join(','),
    timezone: 'auto',
    ...unitParams(args.units),
  });
  const d = await upstream(`${ARCHIVE_BASE}?${p}`, ARCHIVE_TIMEOUT_MS);
  const times = d.daily && Array.isArray(d.daily.time) ? d.daily.time : [];
  if (!times.length) throw new UserError('the archive returned no data for this range');

  const aggregated = days > RAW_MAX_DAYS;
  const columns = [aggregated ? 'month' : 'date', ...(aggregated ? ['days'] : []), ...fields];
  const rows = aggregated
    ? aggregateMonthly(times, d.daily, fields)
    : times.map((t, i) => [t, ...fields.map((f) => (d.daily[f] ? d.daily[f][i] : null))]);

  const lines = [`✅ ${aggregated ? 'MONTHLY AGGREGATES' : 'DAILY ROWS'} for ${loc.label}, ${args.start_date} to ${args.end_date}.`, loc.note];
  if (aggregated) lines.push('ℹ️ Range is longer than 92 days, so rows are monthly aggregates; "days" is how many days the month holds in this range (edge months can be partial).');
  if (args.start_date < ERA5_BOUNDARY) lines.push('ℹ️ Before 1979 the ERA5 observing system was much sparser; part of any step across 1979 is the instruments. Precipitation is the weakest variable.');
  const nulls = rows.some((r) => r.some((v) => v === null));
  if (nulls) lines.push('ℹ️ Some values are null (no data, e.g. the last few days before today).');

  const out = text(lines, {
    location: { label: loc.label, latitude: loc.lat, longitude: loc.lon, timezone: d.timezone || null },
    resolution: aggregated ? 'monthly' : 'daily',
    units: d.daily_units || null,
    columns,
    rows,
  });
  if (out.content[0].text.length > MAX_OUT) {
    throw new UserError('result too large; ask for a shorter range or fewer fields');
  }
  return out;
}

const HANDLERS = {
  find_location: toolFindLocation,
  current_weather: toolCurrentWeather,
  daily_history: toolDailyHistory,
};

// -------------------------------------------------------------- JSON-RPC ---

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// Returns a response object, or null for a notification (no id).
async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id !== undefined ? msg.id : null, -32600, 'invalid request');
  }
  if (msg.id === undefined) return null;
  const id = msg.id;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: KNOWN_VERSIONS.includes(asked) ? asked : LATEST_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    case 'server/discover':
      return rpcResult(id, {
        supportedVersions: KNOWN_VERSIONS,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const handler = typeof params.name === 'string' && Object.hasOwn(HANDLERS, params.name) ? HANDLERS[params.name] : null;
      if (!handler) return rpcError(id, -32602, 'unknown tool');
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!args || typeof args !== 'object' || Array.isArray(args)) return rpcError(id, -32602, 'arguments must be an object');
      try {
        return rpcResult(id, await handler(args));
      } catch (err) {
        if (err instanceof UserError) return rpcResult(id, toolError(err.message));
        return rpcResult(id, toolError('internal error'));
      }
    }
    default:
      return rpcError(id, -32601, 'method not found');
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
const plain = (message, status, extra = {}) =>
  new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...extra } });

export async function onRequest({ request }) {
  if (request.method !== 'POST') return plain('POST only', 405, { Allow: 'POST' });
  if (!ipAllowed(request.headers.get('CF-Connecting-IP'))) return plain('forbidden', 403);
  if (!rateOk()) return plain('rate limited', 429, { 'Retry-After': '10' });

  const raw = await request.text();
  if (raw.length > MAX_BODY) return plain('request too large', 413);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(rpcError(null, -32700, 'parse error'), 400);
  }

  if (Array.isArray(body)) {
    if (!body.length || body.length > MAX_BATCH) return reply(rpcError(null, -32600, `batch must hold 1-${MAX_BATCH} messages`), 400);
    const out = (await Promise.all(body.map(handleMessage))).filter((r) => r !== null);
    return out.length ? reply(out) : new Response(null, { status: 202 });
  }
  const out = await handleMessage(body);
  return out ? reply(out) : new Response(null, { status: 202 });
}
