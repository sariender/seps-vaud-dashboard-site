"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const backup = require("../web/weather-backup.js");
const ROOT = path.resolve(__dirname, "..");
const NOW = Date.parse("2026-11-27T16:40:00Z");
const HEADER = "station_abbr;reference_timestamp;tre200s0;ure200s0;fu3010z0;gre000z0;prestas0;note";

function dateLabel(value) {
  const date = new Date(value), pad = number => String(number).padStart(2, "0");
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
function row(time = NOW - 600_000, values = [4.4, 73.2, 7.2, 0, 959.5], station = "PUY") {
  return [station, dateLabel(time), ...values, '"quoted; note with ""marks"""'].join(";");
}
const csv = (...rows) => `\uFEFF${HEADER}\r\n${rows.join("\r\n")}\r\n`;

function python(code, value) {
  const result = spawnSync("python3", ["-c", "import json,sys\nfrom datetime import datetime\nimport server\nv=json.load(sys.stdin)\n" + code],
    { cwd: ROOT, input: JSON.stringify(value), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function harness() {
  let clock = NOW, mode = "success", finish = null, timer = null, kernelAdvance = 0, source = null, wbgt = 8.25;
  const calls = [], calculations = [];
  const client = backup.createClient({ now: () => clock,
    setTimeout: (callback, ms) => { assert.equal(ms, 20_000); timer = callback; return 1; },
    clearTimeout: () => { timer = null; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (mode === "failure") throw new TypeError("Network unavailable");
      if (mode === "pending") await new Promise(resolve => { finish = resolve; });
      return new Response(csv(row(source ?? Math.floor(clock / 60_000) * 60_000 - 600_000)));
    },
    calculate: async observation => {
      calculations.push(observation);
      if (mode === "kernel-failure") throw new Error("Kernel unavailable");
      if (mode === "kernel-pending") await new Promise(resolve => { finish = resolve; });
      clock += kernelAdvance;
      return wbgt;
    },
  });
  return { client, calls, calculations, setClock: value => { clock = value; }, setMode: value => { mode = value; },
    sourceAt: value => { source = value; }, advanceKernel: value => { kernelAdvance = value; },
    setWBGT: value => { wbgt = value; }, expire: () => timer(), finish: () => finish() };
}

test("CSV observations match Python, selecting one complete timestamp rather than mixing rows", () => {
  const text = csv(row(NOW - 600_000), row(NOW, [5.1, "", 18, 25, 960]),
    row(NOW - 1_200_000, [3, 88, 12, 0, 958]), row(NOW + 600_000, [8, 80, 10, 2, 960], "LAU"));
  const actual = backup.parseObservation(text, NOW);
  const expected = python("print(json.dumps(server.parse_observation(v['csv'],now=datetime.fromisoformat(v['now'].replace('Z','+00:00')))))", {
    csv: text, now: new Date(NOW).toISOString(),
  });
  assert.deepEqual(actual, expected);
  assert.equal(actual.observed_at, "2026-11-27T16:30:00Z");
  assert.equal(actual.wind_speed_m_s, 2);
  assert.equal(backup.csvRows(text)[1][7], 'quoted; note with "marks"');
  assert.deepEqual(backup.csvRows('x;y\n"multi\nline";"a""b"\n')[1], ["multi\nline", 'a"b']);
});

test("missing, nondecimal, nonfinite or implausible fields reject a whole observation", () => {
  for (const [index, values] of [[0, ["", "0x10", "NaN", "Infinity", "-81", "66"]],
    [1, ["", "-1", "101"]], [2, ["", "-1", "301"]], [3, ["", "-1", "1601"]],
    [4, ["", "499", "1101"]]]) {
    for (const value of values) {
      const readings = [4.4, 73.2, 7.2, 0, 959.5]; readings[index] = value;
      assert.throws(() => backup.parseObservation(csv(row(NOW - 600_000, readings)), NOW), /No complete valid/);
    }
  }
  assert.throws(() => backup.parseObservation("station_abbr;reference_timestamp\nPUY;27.11.2026 16:30", NOW), /No complete valid/);
  assert.throws(() => backup.parseObservation(csv(row(NOW, undefined, "LAU")), NOW), /No Pully/);
  assert.throws(() => backup.parseObservation("", NOW), /No Pully/);
  assert.throws(() => backup.csvRows('x;y\n"unfinished'), /Incomplete quoted/);
  assert.throws(() => backup.csvRows('x;y\n"closed"extra;1'), /Invalid quoted/);
});

test("UTC date validation and future-row behavior follow the backend", () => {
  assert.equal(backup.timestamp("29.02.2024 9:5"), Date.parse("2024-02-29T09:05:00Z"));
  assert.equal(backup.timestamp("01.01.0099 00:00"), Date.parse("0099-01-01T00:00:00Z"));
  for (const value of ["29.02.2025 10:00", "31.11.2026 10:00", "00.11.2026 10:00",
    "27.13.2026 10:00", "27.11.2026 24:00", "27.11.2026 12:60", "27.11.0000 12:00", null]) {
    assert.throws(() => backup.timestamp(value), /Invalid observation timestamp/);
  }
  assert.throws(() => backup.parseObservation(csv(row(NOW + 60_000, [4, "", 12, 0, 960]), row()), NOW), /future/);
  assert.throws(() => backup.parseObservation(csv(row().replace("27.11.2026", "31.11.2026")), NOW), /timestamp/);
  assert.throws(() => backup.parseObservation(csv(row()), NaN), /clock/);
});

test("all risk boundaries match Python and classify before rounding", () => {
  const values = [-6, 20.9999999, 21, 24.9999999, 25, 27.9999999, 28, 30.9999999, 31, 33];
  const expected = python("print(json.dumps([server.classify_risk(x) for x in v]))", values);
  assert.deepEqual(values.map(backup.classifyRisk), expected);
  for (const value of [NaN, Infinity, null, "25"]) assert.throws(() => backup.classifyRisk(value));
});

test("successful payload and original deadlines exactly match WeatherStore", async () => {
  const h = harness(); h.advanceKernel(1000);
  const payload = await h.client.fetch();
  const expected = python([
    "store=server.WeatherStore()",
    "store.update(v['observation'],fetched_at=datetime.fromisoformat(v['fetched_at'].replace('Z','+00:00')))",
    "print(json.dumps(store.snapshot(now=datetime.fromisoformat(v['fetched_at'].replace('Z','+00:00')))))",
  ].join("\n"), { observation: payload.observation, fetched_at: payload.fetched_at });
  assert.deepEqual(payload, expected);
  assert.equal(payload.fetched_at, "2026-11-27T16:40:01Z");
  assert.equal(payload.valid_until, "2026-11-27T17:41:21Z");
  assert.equal(h.calls[0].url, backup.WEATHER_URL);
  for (const [key, value] of Object.entries({ method: "GET", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error" })) {
    assert.equal(h.calls[0].options[key], value);
  }
  assert.equal(h.calculations[0].observed_at, "2026-11-27T16:30:00Z");
  assert.equal(h.calculations[0].wbgt_c, undefined, "the kernel receives original raw measurements only");
});

test("cached reads avoid provider/model calls and refresh once per hour", async () => {
  const h = harness(), first = await h.client.fetch();
  const second = await h.client.fetch();
  assert.deepEqual(second, first); assert.equal(h.calls.length, 1); assert.equal(h.calculations.length, 1);
  second.observation.air_temperature_c = 65;
  assert.equal((await h.client.fetch()).observation.air_temperature_c, 4.4);
  h.setClock(NOW + 3_600_000);
  const updated = await h.client.fetch();
  assert.equal(h.calls.length, 2); assert.equal(h.calculations.length, 2);
  assert.equal(updated.observation.observed_at, "2026-11-27T17:30:00Z");
  assert.equal(updated.fetched_at, "2026-11-27T17:40:00Z");
});

test("source rows never become fresh through fetching or a slow model computation", async () => {
  const h = harness(); h.sourceAt(NOW - 1_800_000);
  assert.equal((await h.client.fetch()).status, "live", "30 minutes exactly is accepted");
  for (const mutate of [
    next => next.sourceAt(NOW - 1_860_000),
    next => { next.sourceAt(NOW - 1_800_000); next.advanceKernel(1); },
  ]) {
    const next = harness(); mutate(next);
    await assert.rejects(next.client.fetch(), /out of date/);
    assert.equal(next.client.getState().fetched_at, null);
  }
  for (const wbgt of [NaN, Infinity, null, "8", 81, -81]) {
    const next = harness(); next.setWBGT(wbgt);
    await assert.rejects(next.client.fetch(), /valid WBGT/);
  }
});

test("network and kernel failures retain only the original valid cache and throttle retries", async () => {
  for (const mode of ["failure", "kernel-failure"]) {
    const h = harness(), first = await h.client.fetch();
    h.setClock(NOW + 3_600_000); h.setMode(mode);
    const retained = await h.client.fetch();
    assert.match(retained.message, /delayed/);
    for (const key of ["observation", "fetched_at", "valid_until", "expires_at", "risk"]) assert.deepEqual(retained[key], first[key]);
    assert.equal(h.calls.length, 2);
    h.setClock(NOW + 3_650_000); await h.client.fetch(); assert.equal(h.calls.length, 2);
    h.setClock(NOW + 3_681_000); await assert.rejects(h.client.fetch()); assert.equal(h.calls.length, 3);
    await assert.rejects(h.client.fetch()); assert.equal(h.calls.length, 3);
  }
});

test("the shared deadline bounds both provider and kernel work, serving one in-flight request", async () => {
  for (const mode of ["pending", "kernel-pending"]) {
    const h = harness(); h.setMode(mode);
    const first = h.client.fetch(), second = h.client.fetch(); assert.equal(first, second);
    await new Promise(setImmediate); assert.equal(h.calls.length, 1); assert.equal(h.client.getState().pending, true);
    const rejected = assert.rejects(first, /timed out/); h.expire(); await rejected;
    assert.equal(h.calls[0].options.signal.aborted, true);
    h.finish(); await new Promise(setImmediate);
    assert.equal(h.client.getState().fetched_at, null); assert.equal(h.client.getState().pending, false);
  }
});

test("initial failures retry at most once a minute and clock rollback invalidates future cache", async () => {
  const h = harness(); h.setMode("failure");
  await assert.rejects(h.client.fetch()); await assert.rejects(h.client.fetch()); assert.equal(h.calls.length, 1);
  h.setClock(NOW + 60_000); h.setMode("success"); await h.client.fetch(); assert.equal(h.calls.length, 2);
  h.setClock(NOW); h.setMode("failure"); await assert.rejects(h.client.fetch()); assert.equal(h.client.getState().fetched_at, null);
  const during = harness(); during.advanceKernel(-1000); await assert.rejects(during.client.fetch(), /clock changed/);
  assert.equal(during.client.getState().fetched_at, null);
});

test("response bounds cover headers, streaming bodies, invalid UTF-8 and HTTP errors", async () => {
  await assert.rejects(backup.readText(new Response("csv", { status: 503 })), /HTTP 503/);
  await assert.rejects(backup.readText(new Response("csv", { headers: { "content-length": "2000001" } })), /size limit/);
  await assert.rejects(backup.readText(new Response(new Uint8Array(2_000_001))), /size limit/);
  await assert.rejects(backup.readText(new Response(Uint8Array.of(255))), /encoded data/);
  assert.equal(await backup.readText(new Response("x;y\n1;2")), "x;y\n1;2");
});
