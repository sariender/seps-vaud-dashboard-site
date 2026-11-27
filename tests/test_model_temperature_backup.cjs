"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const backup = require("../web/model-temperature-backup.js");
const ROOT = path.resolve(__dirname, "..");
const alignment = JSON.parse(fs.readFileSync(path.join(ROOT, "web/assets/maps/water-alignment.json"), "utf8"));
const NOW = Date.parse("2026-11-19T18:25:00Z");
const HOUR = Math.floor(NOW / 3_600_000) * 3600;
const REQUESTED = [
  { longitude: 6.62, latitude: 46.51 }, { longitude: 6.6201, latitude: 46.5101 },
  { longitude: 6.63, latitude: 46.51 }, { longitude: 6.62, latitude: 46.52 },
];
const copy = value => JSON.parse(JSON.stringify(value));

function response(points = REQUESTED, hour = HOUR, duplicates = true) {
  return points.map((point, index) => ({
    ...(duplicates && index === 1 ? points[0] : point), utc_offset_seconds: 0,
    hourly_units: { time: "unixtime", temperature_2m: "°C" },
    hourly: { time: [hour - 3600, hour, hour + 3600],
      temperature_2m: [9, duplicates ? [10, 10, 11, 9][index] : 10 + index / 10, 11],
      weather_code: [1, index === 2 ? 61 : 0, 3], is_day: [1, index === 2 ? 0 : 1, 1] },
  }));
}

function harness() {
  let clock = NOW, mode = "success", calls = [], finish = null, timer = null, timerDelay = null, advance = 0;
  const points = backup.samplingPoints(alignment);
  const client = backup.createClient({ now: () => clock,
    setTimeout: (callback, delay) => { timer = callback; timerDelay = delay; return 1; }, clearTimeout: () => { timer = null; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url === "assets/maps/water-alignment.json") return Response.json(alignment);
      if (mode === "failure") throw new TypeError("Network unavailable");
      if (mode === "pending") await new Promise(resolve => { finish = resolve; });
      clock += advance;
      return Response.json(response(points, Math.floor(clock / 3_600_000) * 3600, false));
    },
  });
  return { client, calls, setClock: value => { clock = value; }, setMode: value => { mode = value; },
    advanceOnFetch: value => { advance = value; }, getFinish: () => finish, expire: () => timer(), getTimerDelay: () => timerDelay };
}

test("sampling and parsed native cells match the Python backend for the same fixtures", () => {
  const rows = response();
  const result = spawnSync("python3", ["-c", [
    "import json,sys", "from datetime import datetime", "from pathlib import Path", "import heat_service as h",
    "v=json.load(sys.stdin)",
    "print(json.dumps({'points':h.sampling_points(Path('web/assets/maps/water-alignment.json')),'source':h.SOURCE,'parsed':h.parse_response(v['rows'],v['requested'],now=datetime.fromisoformat(v['now'].replace('Z','+00:00')))}))",
  ].join("\n")], { cwd: ROOT, input: JSON.stringify({ rows, requested: REQUESTED, now: new Date(NOW).toISOString() }), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const python = JSON.parse(result.stdout);
  assert.deepEqual(backup.samplingPoints(alignment), python.points);
  assert.deepEqual(backup.SOURCE, python.source);
  assert.deepEqual(backup.parseResponse(rows, REQUESTED, NOW), python.parsed);
});

test("request uses 49 fixed native ICON CH1 cells and no elevation downscaling", () => {
  const points = backup.samplingPoints(alignment);
  assert.equal(points.length, 49);
  assert.equal(new Set(points.map(point => JSON.stringify(point))).size, 49);
  const url = new URL(backup.requestURL(points));
  assert.equal(url.origin + url.pathname, "https://api.open-meteo.com/v1/forecast");
  assert.equal(url.searchParams.get("models"), "meteoswiss_icon_ch1");
  assert.equal(url.searchParams.get("hourly"), "temperature_2m,weather_code,is_day");
  assert.equal(url.searchParams.get("cell_selection"), "nearest");
  assert.equal(url.searchParams.get("elevation"), Array(49).fill("nan").join(","));
  assert.equal(url.searchParams.get("latitude").split(",").length, 49);
  assert.equal(url.searchParams.get("longitude").split(",").length, 49);
  assert.equal(url.searchParams.get("timezone"), "GMT");
  assert.equal(url.searchParams.get("timeformat"), "unixtime");
});

test("current UTC hour, deduplicated cells, and nearest returned cell determine conditions", () => {
  const parsed = backup.parseResponse(response(), REQUESTED, NOW);
  assert.equal(parsed.valid_at, "2026-11-19T18:00:00Z");
  assert.equal(parsed.grid_cells, 3);
  assert.equal(parsed.requested_locations, 4);
  assert.deepEqual(parsed.points.map(point => point.temperature_c), [10, 11, 9]);
  assert.equal(parsed.conditions.weather_code, 61);
  assert.equal(parsed.conditions.is_day, false);
  const rows = response();
  for (const row of rows.slice(0, 2)) {
    row.longitude = 6.6277; row.latitude = 46.5079; row.hourly.weather_code[1] = 45;
  }
  rows[2].longitude = 6.638;
  const nearest = backup.parseResponse(rows, REQUESTED, NOW).conditions;
  assert.equal(nearest.longitude, 6.6277);
  assert.equal(nearest.weather_code, 45);
});

test("invalid optional conditions hide only the icon and never substitute a neighboring cell", () => {
  for (const mutate of [
    row => { delete row.hourly.weather_code; }, row => { row.hourly.is_day = null; },
    row => { row.hourly.weather_code.pop(); }, row => { row.hourly.is_day[1] = 2; },
    row => { row.hourly.weather_code[1] = true; }, row => { row.hourly.weather_code[1] = 999; },
    row => { row.hourly.weather_code[1] = "61"; },
  ]) {
    const rows = response(); mutate(rows[2]);
    const parsed = backup.parseResponse(rows, REQUESTED, NOW);
    assert.equal(parsed.conditions, null);
    assert.equal(parsed.grid_cells, 3);
  }
  // Even a later agreeing duplicate cannot repair conditions already found inconsistent.
  const rows = response(), requested = copy(REQUESTED);
  rows[1].hourly.weather_code[1] = 3;
  for (const row of rows.slice(0, 2)) { row.longitude = 6.6277; row.latitude = 46.5079; }
  rows.push(copy(rows[0])); requested.push(copy(REQUESTED[0]));
  assert.equal(backup.parseResponse(rows, requested, NOW).conditions, null);
});

test("missing hours, malformed arrays, units, remote cells and invalid temperatures reject the field", () => {
  for (const mutate of [
    rows => rows.pop(), rows => { rows[0] = null; }, rows => { rows[0].error = true; },
    rows => { rows[0].hourly.temperature_2m[1] = null; },
    rows => { rows[0].hourly.temperature_2m[1] = true; },
    rows => { rows[0].hourly.temperature_2m[1] = Infinity; },
    rows => { rows[0].hourly.temperature_2m[1] = 66; },
    rows => { rows[0].hourly.temperature_2m.pop(); },
    rows => { rows[0].hourly.time[1] = rows[0].hourly.time[0]; },
    rows => { rows[0].hourly.time[1] = true; },
    rows => { rows[0].hourly_units.temperature_2m = "°F"; },
    rows => { rows[0].hourly_units.time = "iso8601"; },
    rows => { rows[0].utc_offset_seconds = 3600; },
    rows => { rows[0].longitude = 7.1; }, rows => { rows[0].latitude = NaN; },
    rows => { rows[1].hourly.temperature_2m[1] = 12; },
  ]) {
    const rows = response(); mutate(rows);
    assert.throws(() => backup.parseResponse(rows, REQUESTED, NOW));
  }
  assert.throws(() => backup.parseResponse(response(), REQUESTED, NOW + 7_200_000), /current forecast hour/);
  const rows = response(); rows[2].longitude = 6.62; rows[2].hourly.temperature_2m[1] = 10;
  assert.throws(() => backup.parseResponse(rows, REQUESTED, NOW), /Too few distinct/);
});

test("completed fetch timestamps and payload deadlines match the backend, and cached reads do not poll", async () => {
  const h = harness();
  h.advanceOnFetch(1000);
  const first = await h.client.fetch();
  assert.equal(first.fetched_at, "2026-11-19T18:25:01Z");
  assert.equal(first.valid_until, "2026-11-19T19:26:21Z");
  assert.equal(first.valid_at, "2026-11-19T18:00:00Z");
  assert.equal(first.status, "live");
  assert.equal(first.mode, "live");
  assert.equal(first.refresh_seconds, 3600);
  assert.deepEqual(first.source, backup.SOURCE);
  assert.equal(h.calls[1].options.mode, "cors");
  assert.equal(h.calls[1].options.credentials, "omit");
  const cached = await h.client.fetch();
  assert.deepEqual(cached, first);
  assert.equal(h.calls.length, 2);
  cached.points[0].temperature_c = -80;
  assert.equal((await h.client.fetch()).points[0].temperature_c, first.points[0].temperature_c);
  h.setClock(Date.parse(first.fetched_at) + 3_600_000);
  const refreshed = await h.client.fetch();
  assert.equal(h.calls.length, 3);
  assert.equal(refreshed.valid_at, "2026-11-19T19:00:00Z");
});

test("the current forecast hour is selected after completion across an hour boundary", async () => {
  const h = harness(); h.setClock(Date.parse("2026-11-19T18:59:59Z")); h.advanceOnFetch(2000);
  const result = await h.client.fetch();
  assert.equal(result.valid_at, "2026-11-19T19:00:00Z");
  assert.equal(result.fetched_at, "2026-11-19T19:00:01Z");
});

test("one in-flight request serves concurrent callers and times out after 20 seconds", async () => {
  const h = harness(); h.setMode("pending");
  const first = h.client.fetch(), second = h.client.fetch();
  assert.equal(first, second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, 2);
  assert.equal(h.client.getState().pending, true);
  assert.equal(h.getTimerDelay(), 20_000);
  const rejection = assert.rejects(first, /timed out/);
  h.expire();
  await rejection;
  assert.equal(h.calls[1].options.signal.aborted, true);
  h.getFinish()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.client.getState().fetched_at, null);
  assert.equal(h.client.getState().pending, false);
});

test("failed retries retain source timestamps only until the original deadline and are throttled", async () => {
  const h = harness(), first = await h.client.fetch();
  h.setClock(NOW + 3_600_000); h.setMode("failure");
  const retained = await h.client.fetch();
  assert.match(retained.message, /delayed/);
  for (const key of ["fetched_at", "valid_at", "valid_until", "points", "conditions"]) {
    assert.deepEqual(retained[key], first[key]);
  }
  assert.equal(h.calls.length, 3);
  h.setClock(NOW + 3_650_000); await h.client.fetch(); assert.equal(h.calls.length, 3);
  h.setClock(NOW + 3_681_000);
  await assert.rejects(h.client.fetch(), /Network unavailable/);
  assert.equal(h.calls.length, 4);
  await assert.rejects(h.client.fetch(), /Network unavailable/);
  assert.equal(h.calls.length, 4);
});

test("first failure is throttled and clock rollback invalidates a future cache without extending it", async () => {
  const h = harness(); h.setMode("failure");
  await assert.rejects(h.client.fetch());
  await assert.rejects(h.client.fetch());
  assert.equal(h.calls.length, 2);
  h.setClock(NOW + 60_000); h.setMode("success");
  const first = await h.client.fetch();
  assert.equal(h.calls.length, 3);
  h.setClock(NOW); h.setMode("failure");
  await assert.rejects(h.client.fetch());
  assert.equal(h.client.getState().fetched_at, null);
  assert.equal(first.fetched_at, "2026-11-19T18:26:00Z");
  const inFlight = harness(); inFlight.advanceOnFetch(-1000);
  await assert.rejects(inFlight.client.fetch(), /clock changed/);
  assert.equal(inFlight.client.getState().fetched_at, null);
});

test("response bounds apply to advertised and streamed bytes, invalid JSON and HTTP failures", async () => {
  await assert.rejects(backup.readJSON(new Response("{}", { status: 503 })), /HTTP 503/);
  await assert.rejects(backup.readJSON(new Response("{}", { headers: { "content-length": "2000001" } })), /size limit/);
  await assert.rejects(backup.readJSON(new Response(new Uint8Array(2_000_001))), /size limit/);
  await assert.rejects(backup.readJSON(new Response("{")), SyntaxError);
  assert.deepEqual(await backup.readJSON(Response.json({ ok: true })), { ok: true });
});
