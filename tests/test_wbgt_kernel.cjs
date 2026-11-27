"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const wbgt = require("../web/wbgt-kernel.js");

const base = [2026, 7, 15, 12, 0, 0, 10, 1, 46.512283, 6.667517, 800, 960, 32, 60, 1, 10, 1];
function input(changes = {}) {
  return Object.assign([...base], changes);
}
function observation(changes = {}) {
  return { observed_at: "2026-07-15T12:00:00Z", air_temperature_c: 32,
    relative_humidity_percent: 60, wind_speed_m_s: 1, solar_w_m2: 800, pressure_hpa: 960,
    ...changes };
}
function nativeResults(rows) {
  const script = `
import importlib.metadata, json, math, sys
from lwbgt import Input, calculate
assert importlib.metadata.version("lwbgt") == "1.2.1"
outputs = []
for row in json.load(sys.stdin):
    result = calculate(Input(*row))
    value = float(result.wbgt_c)
    outputs.append(value if result.status == 0 and math.isfinite(value) and -80 <= value <= 80 else None)
json.dump(outputs, sys.stdout, allow_nan=False)
`;
  return JSON.parse(execFileSync(process.env.WBGT_TEST_PYTHON || "python", ["-c", script], {
    input: JSON.stringify(rows), encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  }));
}

test("the bundled browser kernel initializes lazily and needs no fetch", async () => {
  let initializations = 0;
  const wasm = Object.create(WebAssembly);
  wasm.instantiate = (...args) => { initializations++; return WebAssembly.instantiate(...args); };
  const context = { console, WebAssembly: wasm, atob, TextDecoder, TextEncoder, URL,
    fetch: () => { throw new Error("The WBGT bundle must not fetch resources."); } };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/wbgt-kernel.js"), "utf8"), context);
  assert.equal(initializations, 0);
  assert.equal(typeof context.WBGTKernel, "function");
  const results = await Promise.all([context.WBGTBrowser.calculate(observation()), context.WBGTBrowser.calculate(observation())]);
  assert.ok(results.every(Number.isFinite));
  assert.equal(results[0], results[1]);
  assert.equal(initializations, 1);
});

test("WASM matches pinned native lwbgt across seasons, risk levels and model branches", async t => {
  const rows = [];
  // Seasonal and diurnal Pully conditions, then a heat-risk grid.
  for (const [month, temperature] of [[1, -8], [4, 16], [7, 32], [11, 7]]) {
    for (const hour of [0, 6, 12, 18]) {
      for (const wind of [0, 0.3, 2, 8]) {
        rows.push(input({ 1: month, 3: hour, 10: hour === 12 ? 800 : hour === 6 ? 100 : 0,
          12: temperature, 13: hour === 0 ? 90 : 60, 14: wind }));
      }
    }
  }
  for (const temperature of [18, 24, 28, 32, 36, 40]) {
    for (const humidity of [20, 50, 85]) {
      for (const solar of [0, 350, 950]) {
        for (const wind of [0.1, 1, 5]) rows.push(input({ 10: solar, 12: temperature, 13: humidity, 14: wind }));
      }
    }
  }
  // UTC rollover, leap day, supported year limits, hemisphere and wind scaling branches.
  rows.push(input({ 0: 2024, 1: 2, 2: 29, 3: 0, 4: 0, 10: 0 }));
  rows.push(input({ 0: 1950, 1: 1, 2: 1, 3: 0, 10: 0 }));
  rows.push(input({ 0: 2049, 1: 12, 2: 31, 3: 23, 4: 50, 10: 0 }));
  for (const latitude of [-65, -23.5, 0, 23.5, 65]) {
    for (const hour of [0, 12]) {
      for (const urban of [0, 1]) {
        for (const vertical of [-1, 1]) {
          rows.push(input({ 3: hour, 7: urban, 8: latitude, 9: latitude === 0 ? 103 : 6.6,
            10: hour ? 850 : 0, 14: 0.5, 15: 30, 16: vertical }));
        }
      }
    }
  }
  const expected = nativeResults(rows);
  const module = await wbgt.createKernel();
  let maximumDifference = 0;
  let valid = 0;
  const risks = new Set();
  rows.forEach((row, index) => {
    const actual = module._dashboard_wbgt(...row);
    if (expected[index] === null) {
      assert.ok(Number.isNaN(actual), `case ${index} must reject native failure`);
      return;
    }
    const difference = Math.abs(actual - expected[index]);
    maximumDifference = Math.max(difference, maximumDifference);
    assert.ok(difference <= 1e-4, `case ${index}: WASM ${actual} vs native ${expected[index]} (difference ${difference})`);
    valid++;
    risks.add(expected[index] < 21 ? 0 : expected[index] < 25 ? 1 : expected[index] < 28 ? 2 : expected[index] < 31 ? 3 : 4);
  });
  assert.ok(valid >= 250);
  assert.equal(risks.size, 5);
  t.diagnostic(`${valid}/${rows.length} valid cases; maximum native/WASM difference ${maximumDifference} °C`);
});

test("the dashboard adapter preserves UTC dates and exact Pully model settings", async () => {
  const rows = [input(), input({ 0: 2024, 1: 2, 2: 29, 3: 0, 4: 0, 10: 0, 12: -2, 13: 95 }),
    input({ 1: 12, 2: 31, 3: 23, 4: 50, 10: 0, 12: 4, 13: 80, 14: 3.1 })];
  const expected = nativeResults(rows);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const date = new Date(Date.UTC(row[0], row[1] - 1, row[2], row[3], row[4]));
    const actual = await wbgt.calculate(observation({ observed_at: date.toISOString(),
      solar_w_m2: row[10], pressure_hpa: row[11], air_temperature_c: row[12],
      relative_humidity_percent: row[13], wind_speed_m_s: row[14] }));
    assert.ok(Math.abs(actual - expected[index]) <= 1e-4);
  }
});

test("invalid inputs and native solver failures reject without invented WBGT values", async () => {
  const invalid = [null, {}, observation({ observed_at: "2026-02-30T12:00:00Z" }),
    observation({ observed_at: "2026-07-15T12:00:00+02:00" }), observation({ observed_at: "" }),
    observation({ air_temperature_c: "32" }), observation({ air_temperature_c: 66 }),
    observation({ relative_humidity_percent: -1 }), observation({ relative_humidity_percent: 101 }),
    observation({ wind_speed_m_s: NaN }), observation({ wind_speed_m_s: -1 }),
    observation({ solar_w_m2: Infinity }), observation({ solar_w_m2: -1 }),
    observation({ pressure_hpa: null }), observation({ pressure_hpa: 499 }),
    observation({ observed_at: "2050-07-15T12:00:00Z" })];
  for (const value of invalid) await assert.rejects(wbgt.calculate(value));
  assert.ok(Number.isFinite(await wbgt.calculate(observation())), "invalid requests must not poison the shared kernel");
});
