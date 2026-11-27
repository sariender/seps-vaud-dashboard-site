"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const water = require("../web/water-backup.js");
const ROOT = path.join(__dirname, "..");
const ALIGNMENT = JSON.parse(fs.readFileSync(path.join(ROOT, "web/assets/maps/water-alignment.json"), "utf8"));
const MS = "http://mapserver.gis.umn.edu/mapserver", GML = "http://www.opengis.net/gml";
const NOW = Date.parse("2026-11-27T16:20:00Z");
const checkedAt = "2026-11-27T16:20:00Z";
const row = (id = 1, changes = {}) => ({ object_id: id, name: "Fontaine test", statut: "Ouvert",
  qualiteeau: "Eau potable", href_go: `https://example.test/?idObjet=${id}`, east: 2538000, north: 1152000, ...changes });
const escapeXML = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
function xml(rows, declared = rows.length) {
  return `<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs" xmlns:ms="${MS}" xmlns:gml="${GML}" numberOfFeatures="${declared}">`
    + rows.map(item => '<gml:featureMember><ms:planville_gofontaine>'
      + ["name", "statut", "qualiteeau", "href_go", "statutcomplement"].filter(key => key in item)
        .map(key => `<ms:${key}>${escapeXML(item[key])}</ms:${key}>`).join("")
      + `<ms:geom><gml:Point><gml:pos>${item.east} ${item.north}</gml:pos></gml:Point></ms:geom>`
      + '</ms:planville_gofontaine></gml:featureMember>').join("") + '</wfs:FeatureCollection>';
}

// Node has no DOMParser. Python's standard XML parser provides the DOM fixture
// structure; production parsing is checked in real Chrome by the browser QA.
function element(data) {
  const match = /^\{([^}]+)\}(.*)$/.exec(data.tag);
  const node = { namespaceURI: match?.[1] || null, localName: match?.[2] || data.tag,
    children: data.children.map(element), getAttribute: name => data.attrs[name] ?? null };
  node.textContent = data.text + node.children.map((child, index) => child.textContent + data.children[index].tail).join("");
  node.getElementsByTagNameNS = (ns, local) => node.children.flatMap(child => [child,
    ...child.getElementsByTagNameNS("*", "*")]).filter(child => (ns === "*" || child.namespaceURI === ns)
      && (local === "*" || child.localName === local));
  return node;
}
class XMLFixtureParser {
  parseFromString(text, type) {
    assert.equal(type, "application/xml");
    const script = 'import json,sys,xml.etree.ElementTree as E\n'
      + 'def encode(n): return {"tag":n.tag,"attrs":n.attrib,"text":n.text or "","tail":n.tail or "","children":[encode(c) for c in n]}\n'
      + 'print(json.dumps(encode(E.fromstring(sys.stdin.read()))))';
    const result = spawnSync("python3", ["-c", script], { input: text, encoding: "utf8", maxBuffer: 6_000_000 });
    const documentElement = result.status === 0 ? element(JSON.parse(result.stdout))
      : element({ tag: "{http://www.mozilla.org/newlayout/xml/parsererror.xml}parsererror", text: "invalid", tail: "", attrs: {}, children: [] });
    return { documentElement, getElementsByTagNameNS: (ns, name) => [documentElement,
      ...documentElement.getElementsByTagNameNS("*", "*")].filter(node => (ns === "*" || node.namespaceURI === ns)
        && (name === "*" || node.localName === name)) };
  }
}
const parse = text => water.parseRegister(text, XMLFixtureParser);
const goodRows = [row(1), row(2, { name: "Robinet test" })];
const response = (value, options = {}) => new Response(value, { headers: { "content-type": "text/plain" }, ...options });
function clientOptions(changes = {}) {
  return { alignment: ALIGNMENT, baselineCount: 2, parseRegister: parse, now: () => NOW,
    fetchImpl: async () => response(xml(goodRows)), ...changes };
}

test("request uses the same complete City WFS layer and LV95 coordinates", () => {
  const url = new URL(water.requestURL());
  assert.equal(url.origin, "https://map.lausanne.ch"); assert.equal(url.pathname, "/mapserv_proxy");
  assert.deepEqual(Object.fromEntries(url.searchParams), { ogcserver: "source for image/png", SERVICE: "WFS", VERSION: "1.1.0",
    REQUEST: "GetFeature", TYPENAME: "planville_gofontaine", SRSNAME: "EPSG:2056", MAXFEATURES: "5000" });
});

test("complete register parsing and illustrated points match the existing Python method", () => {
  const rows = [row(7, { name: "Douche test" }), row(6, { statut: "Fermé" }), row(5, { qualiteeau: "Eau non potable" }),
    row(4, { qualiteeau: "Eau de source non contrôlée" }), row(3, { name: "Robinet test" }),
    row(2, { name: "Fontaine à boire test", statutcomplement: "Accès limité" }),
    row(97332, { name: "Fontaine Ouchy", east: 2537786.87, north: 1150734.73 }),
    row(9, { east: 2600000, north: 1200000 }), row(1)];
  const body = xml(rows), records = parse(body);
  const actual = water.mapRecords(records, water.createAlignment(ALIGNMENT), checkedAt);
  const code = 'import json,sys\nfrom pathlib import Path\nimport water_service as w\n'
    + 'd=json.load(sys.stdin)\na=w.IllustrationAlignment(Path("web/assets/maps/water-alignment.json"))\n'
    + 'print(json.dumps(w._points(w.parse_register(d["xml"].encode()),a,d["checked_at"]),ensure_ascii=False))';
  const result = spawnSync("python3", ["-c", code], { cwd: ROOT, input: JSON.stringify({ xml: body, checked_at: checkedAt }), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(actual, JSON.parse(result.stdout));
  assert.deepEqual(actual.map(point => point.city_object_id), [1, 2, 3, 97332]);
  assert.equal(actual[1].station_type, "drinking_tap");
  assert.equal(actual.at(-1).anchor_type, "reviewed_city_location");
  assert.equal(actual.at(-1).grouped_outlets, 1);
});

test("XML errors, unsafe declarations, wrong namespaces, duplicate IDs and incomplete counts are rejected", () => {
  const invalid = ["not XML", "<ServiceException>down</ServiceException>", xml([]), xml(goodRows, 3),
    xml([row(), row()]), xml([row(1, { name: "" })]), xml([row(1, { east: NaN })]),
    xml([row(1, { north: 1500000 })]), xml([row(1, { east: "0x26ba60" })]), xml([row(1, { href_go: "https://example.test/" })]),
    xml([row()]).replace('numberOfFeatures="1"', 'numberOfFeatures="invalid"'),
    xml([row()]).replace('http://www.opengis.net/wfs', 'https://example.test/not-wfs'),
    '<!DOCTYPE root [<!ENTITY sample "x">]>' + xml([row()])];
  for (const body of invalid) assert.throws(() => parse(body), Error, body.slice(0, 100));
  assert.equal(parse(xml(goodRows, "unknown")).length, 2);
});

test("alignment preserves reviewed anchors only within their coordinate tolerance and never extrapolates", () => {
  const alignment = water.createAlignment(ALIGNMENT), placement = ALIGNMENT.station_placements[0];
  assert.deepEqual(alignment.position(placement.longitude, placement.latitude, placement.city_object_id), [placement.x, placement.y]);
  assert.equal(alignment.placementFor(placement.longitude + .01, placement.latitude, placement.city_object_id), null);
  assert.equal(alignment.position(0, 0), null); assert.equal(alignment.position(NaN, 46.5), null);
  assert.throws(() => water.createAlignment({ ...ALIGNMENT, station_placements: [placement, placement] }));
  assert.throws(() => water.createAlignment({ ...ALIGNMENT, triangles: [{ ground: [[0, 0], [0, 0], [1, 1]], artwork: [[0, 0], [1, 1], [2, 2]] }] }));
});

test("one in-flight request and hourly cache avoid repeated City requests; refreshed copies are isolated", async () => {
  let clock = NOW, calls = 0, release;
  const client = water.createClient(clientOptions({ now: () => clock, fetchImpl: async (_url, options) => {
    calls++; assert.equal(options.mode, "cors"); assert.equal(options.credentials, "omit"); assert.equal(options.redirect, "error");
    await new Promise(resolve => { release = resolve; }); return response(xml(goodRows));
  } }));
  const first = client.fetch(), concurrent = client.fetch(); assert.equal(first, concurrent); assert.equal(calls, 1);
  release(); const result = await first; assert.equal(result.status, "current"); assert.equal(result.checked_at, checkedAt);
  assert.equal(result.max_age_seconds, 3680); assert.equal(result.points.length, 2);
  result.points[0].name = "mutated"; clock += 3_599_000;
  assert.notEqual((await client.fetch()).points[0].name, "mutated"); assert.equal(calls, 1);
});

test("closed eligible locations are a valid empty list, not a fallback to saved fountains", async () => {
  const client = water.createClient(clientOptions({ fetchImpl: async () => response(xml([row(1, { statut: "Fermé" }), row(2, { statut: "Fermé" })])) }));
  const result = await client.fetch(); assert.equal(result.status, "current"); assert.deepEqual(result.points, []); assert.equal(result.available_count, 0);
});

test("production client loads only local calibration metadata before requesting the complete register", async () => {
  const calls = [];
  const client = water.createClient({ now: () => NOW, parseRegister: parse, fetchImpl: async (url, options) => {
    calls.push({ url, mode: options.mode, credentials: options.credentials });
    if (url.endsWith("water-alignment.json")) return response(JSON.stringify(ALIGNMENT));
    if (url.endsWith("category-scenes.json")) return response(JSON.stringify({ water_source: { citywide_records: 2 } }));
    return response(xml(goodRows));
  } });
  const result = await client.fetch(); assert.equal(result.available_count, 2);
  assert.deepEqual(calls.slice(0, 2).map(call => call.mode), ["same-origin", "same-origin"]);
  assert.equal(calls[2].mode, "cors"); assert.ok(calls.every(call => call.credentials === "omit"));
  assert.equal(client.getState().raw_count, 2);
});

test("failed hourly refresh retains original timestamp only until expiry and throttles failures", async () => {
  let clock = NOW, calls = 0;
  const client = water.createClient(clientOptions({ now: () => clock, fetchImpl: async () => {
    if (++calls > 1) throw new Error("network unavailable"); return response(xml(goodRows));
  } }));
  const initial = await client.fetch(); clock += 3_600_000;
  const delayed = await client.fetch(); assert.equal(delayed.status, "delayed"); assert.equal(delayed.checked_at, initial.checked_at);
  assert.equal(client.getState().valid_until, "2026-11-27T17:21:20Z"); assert.equal(calls, 2);
  clock += 30_000; assert.equal((await client.fetch()).status, "delayed"); assert.equal(calls, 2);
  clock = NOW + 3_680_001; await assert.rejects(client.fetch(), /network/); assert.equal(calls, 3);
  assert.equal(client.getState().checked_at, initial.checked_at);
});

test("clock rollback invalidates future water cache and clears failure throttle", async () => {
  let clock = NOW, calls = 0;
  const client = water.createClient(clientOptions({ now: () => clock, fetchImpl: async () => {
    calls++; return response(xml(goodRows));
  } }));
  await client.fetch(); clock -= 1000; const refreshed = await client.fetch();
  assert.equal(calls, 2); assert.equal(refreshed.checked_at, "2026-11-27T16:19:59Z");
  assert.equal(client.getState().valid_until, "2026-11-27T17:21:19Z");
});

test("incomplete register or a mass record loss cannot replace the current list", async () => {
  let clock = NOW, count = 0;
  const client = water.createClient(clientOptions({ baselineCount: 6, now: () => clock, fetchImpl: async () => response(
    ++count === 1 ? xml([row(1), row(2), row(3)]) : xml([row(1)])) }));
  const initial = await client.fetch(); assert.equal(initial.available_count, 3); clock += 3_600_000;
  const retained = await client.fetch(); assert.equal(retained.status, "delayed"); assert.equal(retained.available_count, 3);
  assert.equal(retained.checked_at, initial.checked_at); assert.equal(client.getState().raw_count, 3);
});

test("the shared deadline covers a stalled body and a late completion cannot renew the cache", async () => {
  let timer, released, clock = NOW, aborted = false;
  const client = water.createClient(clientOptions({ now: () => clock,
    setTimeout: (callback, ms) => { assert.equal(ms, 20_000); timer = callback; return 1; }, clearTimeout: () => {},
    fetchImpl: async (_url, options) => { options.signal.addEventListener("abort", () => { aborted = true; });
      return new Response(new ReadableStream({ start(controller) { released = () => {
        controller.enqueue(new TextEncoder().encode(xml(goodRows))); controller.close(); }; } })); },
  }));
  const pending = client.fetch(); await new Promise(setImmediate); clock += 20_000; timer();
  await assert.rejects(pending, /timed out/); assert.equal(aborted, true); assert.equal(client.getState().checked_at, null);
  released(); await new Promise(setImmediate); assert.equal(client.getState().checked_at, null);
});

test("bounded streaming rejects oversized headers, chunked responses and invalid UTF-8", async () => {
  await assert.rejects(water.readText(new Response("x", { headers: { "content-length": "2000001" } })), /size limit/);
  await assert.rejects(water.readText(new Response(new Uint8Array(2_000_001))), /size limit/);
  await assert.rejects(water.readText(new Response(new Uint8Array([0xff]))));
  await assert.rejects(water.readText(new Response("bad", { status: 502 })), /HTTP 502/);
});
