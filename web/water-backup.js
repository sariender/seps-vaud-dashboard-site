/* Direct City register backup; use the same reviewed illustration alignment. */
(function (root) {
  "use strict";
  const SOURCE_URL = "https://map.lausanne.ch/mapserv_proxy";
  const ALIGNMENT_URL = "assets/maps/water-alignment.json";
  const SCENES_URL = "assets/maps/category-scenes.json";
  const MS = "http://mapserver.gis.umn.edu/mapserver";
  const GML = "http://www.opengis.net/gml";
  const MAX_FEATURES = 5000;
  const MAX_BYTES = 2_000_000;
  const REFRESH_MS = 3_600_000;
  const DISPLAY_MS = 3_680_000;
  const TIMEOUT_MS = 20_000;
  const RETRY_MS = 60_000;
  const clone = value => JSON.parse(JSON.stringify(value));
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const iso = value => new Date(Math.floor(value / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const round = value => Number(value.toFixed(6));

  function finite(value, label) {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid water ${label}`);
    return value;
  }

  function requestURL() {
    return SOURCE_URL + "?" + new URLSearchParams({
      ogcserver: "source for image/png", SERVICE: "WFS", VERSION: "1.1.0",
      REQUEST: "GetFeature", TYPENAME: "planville_gofontaine", SRSNAME: "EPSG:2056",
      MAXFEATURES: String(MAX_FEATURES),
    });
  }

  function unescapeLink(value) {
    const entities = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", equals: "=" };
    return value.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|quot|apos|lt|gt|equals);/gi, (whole, entity) => {
      if (entity[0] !== "#") return entities[entity.toLowerCase()] || whole;
      const hex = entity[1].toLowerCase() === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
  }

  function parseCollection(collection) {
    if (!collection || collection.localName !== "FeatureCollection"
        || !["http://www.opengis.net/wfs", "http://www.opengis.net/wfs/2.0"].includes(collection.namespaceURI)) {
      throw new Error("The City did not return a fountain FeatureCollection");
    }
    const records = [], seen = new Set();
    for (const member of collection.getElementsByTagNameNS(MS, "planville_gofontaine")) {
      const fields = Object.create(null);
      for (const child of member.children) {
        if (child.namespaceURI === MS) fields[child.localName] = (child.textContent || "").trim();
      }
      const position = member.getElementsByTagNameNS(GML, "pos")[0];
      const coordinates = position?.textContent.trim().split(/\s+/);
      if (!coordinates || coordinates.length !== 2
          || coordinates.some(value => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))) {
        throw new Error("A City fountain has an invalid LV95 position");
      }
      const [east, north] = coordinates.map(value => Number(value));
      if (!Number.isFinite(east) || !Number.isFinite(north)
          || east < 2_400_000 || east > 2_900_000 || north < 1_000_000 || north > 1_400_000) {
        throw new Error("A City fountain has an implausible LV95 position");
      }
      if (!["name", "qualiteeau", "statut"].every(key => fields[key])) {
        throw new Error("A City fountain is missing its name, quality or status");
      }
      const match = /idObjet=(\d+)/.exec(unescapeLink(fields.href_go || ""));
      const objectId = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(objectId) || seen.has(objectId)) {
        throw new Error("The City response has missing or duplicate object IDs");
      }
      seen.add(objectId);
      records.push({ ...fields, object_id: objectId, east, north });
    }
    if (!records.length || records.length >= MAX_FEATURES) {
      throw new Error("The City fountain response is empty or may be truncated");
    }
    for (const name of ["numberOfFeatures", "numberReturned", "numberMatched"]) {
      const declared = collection.getAttribute(name);
      if (declared !== null && declared !== "unknown") {
        if (!/^[+-]?\d+$/.test(declared.trim()) || !Number.isSafeInteger(Number(declared))) {
          throw new Error("Invalid City fountain response count");
        }
        if (Number(declared) !== records.length) throw new Error("The City fountain response is incomplete");
      }
    }
    return records;
  }

  function parseRegister(text, Parser = root.DOMParser) {
    if (typeof text !== "string" || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) {
      throw new Error("Invalid City water XML declarations");
    }
    if (typeof Parser !== "function") throw new Error("City water XML parsing is unavailable");
    const document = new Parser().parseFromString(text, "application/xml");
    if (!document || !document.documentElement || document.getElementsByTagNameNS("*", "parsererror").length) {
      throw new Error("The City water response is not valid XML");
    }
    return parseCollection(document.documentElement);
  }

  function lv95ToWgs84(east, north) {
    const y = (east - 2_600_000) / 1_000_000, x = (north - 1_200_000) / 1_000_000;
    const longitude = 2.6779094 + 4.728982 * y + 0.791484 * y * x
      + 0.1306 * y * x * x - 0.0436 * y ** 3;
    const latitude = 16.9023892 + 3.238272 * x - 0.270978 * y * y
      - 0.002528 * x * x - 0.0447 * y * y * x - 0.0140 * x ** 3;
    return [round(longitude * 100 / 36), round(latitude * 100 / 36)];
  }

  function createAlignment(data) {
    if (!record(data) || !record(data.origin) || !Array.isArray(data.placement_bounds)
        || data.placement_bounds.length !== 4 || !Array.isArray(data.triangles)) {
      throw new Error("Invalid illustration alignment");
    }
    const origin = { ...data.origin }, bounds = [...data.placement_bounds];
    bounds.forEach(value => finite(value, "placement bound"));
    if (!(bounds[0] < bounds[2] && bounds[1] < bounds[3])) throw new Error("Invalid illustration bounds");
    for (const key of ["longitude", "latitude", "east_scale", "north_scale"]) finite(origin[key], "origin");
    if (origin.east_scale <= 0 || origin.north_scale <= 0) throw new Error("Invalid illustration scales");
    const placements = new Map();
    const reviewed = data.station_placements || [];
    if (!Array.isArray(reviewed)) throw new Error("Reviewed station placements must be an array");
    for (const placement of reviewed) {
      const id = placement?.city_object_id;
      if (!record(placement) || !Number.isSafeInteger(id) || id < 1 || placements.has(id)) {
        throw new Error("Reviewed station placements need unique positive City IDs");
      }
      for (const key of ["longitude", "latitude", "x", "y", "coordinate_tolerance_m"]) finite(placement[key], "reviewed coordinate");
      if (placement.longitude < -180 || placement.longitude > 180 || placement.latitude < -90 || placement.latitude > 90
          || placement.x < bounds[0] || placement.x > bounds[2] || placement.y < bounds[1] || placement.y > bounds[3]
          || placement.coordinate_tolerance_m <= 0 || !Number.isSafeInteger(placement.grouped_outlets)
          || placement.grouped_outlets < 1 || placement.placement_method !== "reviewed_illustrated_location"
          || typeof placement.placement_note !== "string" || !placement.placement_note.trim()
          || typeof placement.access_note !== "string") throw new Error("Invalid reviewed station placement metadata");
      placements.set(id, { ...placement });
    }
    const triangles = data.triangles.map(triangle => {
      if (!record(triangle) || ![triangle.ground, triangle.artwork].every(vertices => Array.isArray(vertices)
          && vertices.length === 3 && vertices.every(vertex => Array.isArray(vertex) && vertex.length === 2
            && vertex.every(value => typeof value === "number" && Number.isFinite(value))))) {
        throw new Error("Invalid illustration alignment triangle");
      }
      const ground = triangle.ground.map(point => [...point]), artwork = triangle.artwork.map(point => [...point]);
      const [[ax, ay], [bx, by], [cx, cy]] = ground;
      const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(denominator) < 1e-12) throw new Error("Degenerate illustration alignment triangle");
      return { ground, artwork, denominator };
    });
    if (!triangles.length) throw new Error("The illustration alignment has no triangles");
    function placementFor(longitude, latitude, objectId) {
      const placement = placements.get(objectId);
      if (placement && Math.hypot((longitude - placement.longitude) * origin.east_scale,
        (latitude - placement.latitude) * origin.north_scale) <= placement.coordinate_tolerance_m) return { ...placement };
      return null;
    }
    function position(longitude, latitude, objectId) {
      if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
      const reviewed = placementFor(longitude, latitude, objectId);
      if (reviewed) return [round(reviewed.x), round(reviewed.y)];
      const px = (longitude - origin.longitude) * origin.east_scale;
      const py = (latitude - origin.latitude) * origin.north_scale;
      for (const { ground, artwork, denominator } of triangles) {
        const [[ax, ay], [bx, by], [cx, cy]] = ground;
        const wa = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denominator;
        const wb = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denominator;
        const weights = [wa, wb, 1 - wa - wb];
        if (Math.min(...weights) < -1e-9 || Math.max(...weights) > 1 + 1e-9) continue;
        const x = weights.reduce((sum, weight, index) => sum + weight * artwork[index][0], 0);
        const y = weights.reduce((sum, weight, index) => sum + weight * artwork[index][1], 0);
        return x >= bounds[0] && x <= bounds[2] && y >= bounds[1] && y <= bounds[3] ? [round(x), round(y)] : null;
      }
      return null;
    }
    return Object.freeze({ position, placementFor });
  }

  function mapRecords(records, alignment, checkedAt) {
    const points = [];
    // Python formats integral coordinates as floats after parsing the WFS positions.
    const coordinate = value => Number.isInteger(value) ? `${value}.0` : String(value);
    for (const item of [...records].sort((a, b) => a.object_id - b.object_id)) {
      const name = item.name;
      if (item.qualiteeau !== "Eau potable" || item.statut !== "Ouvert" || name.startsWith("Douche")) continue;
      const [longitude, latitude] = lv95ToWgs84(item.east, item.north);
      const objectId = item.object_id;
      const position = alignment.position(longitude, latitude, objectId);
      if (!position) continue;
      const [x, y] = position, reviewed = alignment.placementFor(longitude, latitude, objectId);
      const cityMap = "https://map.lausanne.ch/?lang=fr&tree_groups=planville_grp"
        + "&tree_group_layers_planville_grp=planville_gofontaine"
        + `&tree_enable_planville_gofontaine=true&map_x=${coordinate(item.east)}`
        + `&map_y=${coordinate(item.north)}&map_zoom=7`;
      const point = {
        id: `city-water-${objectId}`, reference: objectId, name,
        x, y, badge_x: x, badge_y: y, icon_x: x, icon_y: y, callout: false,
        anchor_type: reviewed ? "reviewed_city_location" : "calibrated_city_location",
        position_accuracy: "approximate_on_illustration", city_object_id: objectId,
        station_type: name.startsWith("Fontaine à boire") || name.startsWith("Robinet") ? "drinking_tap" : "potable_fountain",
        water_quality: item.qualiteeau, listed_status: item.statut, status_note: item.statutcomplement || "",
        checked_at: checkedAt, lv95: [item.east, item.north], longitude, latitude,
        source_url: cityMap, city_map_url: cityMap,
        source_record_url: `https://golux.lausanne.ch/goeland/objet/getobjetinfo.php?idObjet=${objectId}`,
      };
      if (reviewed) for (const key of ["grouped_outlets", "placement_note", "access_note"]) point[key] = reviewed[key];
      points.push(point);
    }
    return points;
  }

  async function readText(response) {
    if (!response.ok) throw new Error(`City water request failed (HTTP ${response.status})`);
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_BYTES) { await response.body?.cancel(); throw new Error("The City water response exceeded its size limit"); }
    if (!response.body || typeof response.body.getReader !== "function") throw new Error("City water response cannot be read safely");
    const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) throw new Error("The City water response exceeded its size limit");
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
  }

  function createClient(options = {}) {
    const fetchImpl = options.fetchImpl || root.fetch.bind(root);
    const now = options.now || (() => Date.now());
    const startTimer = options.setTimeout || root.setTimeout.bind(root);
    const stopTimer = options.clearTimeout || root.clearTimeout.bind(root);
    const parse = options.parseRegister || parseRegister;
    let local = options.alignment ? createAlignment(options.alignment) : null;
    let rawCount = options.baselineCount || 0;
    let lastGood = null, pending = null, failedAt = null, failure = null, attemptedAt = null;
    function usable(time) {
      if (!lastGood) return false;
      const checked = Date.parse(lastGood.checked_at);
      if (!Number.isFinite(time) || time < checked) { lastGood = null; return false; }
      return time <= checked + DISPLAY_MS;
    }
    function retained(time, error) {
      if (usable(time)) return { ...clone(lastGood), status: "delayed", last_attempt_at: attemptedAt, error: "City water update unavailable; retrying." };
      throw error;
    }
    function fetchWater() {
      const time = now();
      if (!Number.isFinite(time)) return Promise.reject(new Error("Invalid City water clock"));
      if (usable(time) && time - Date.parse(lastGood.checked_at) < REFRESH_MS) return Promise.resolve(clone(lastGood));
      if (pending) return pending;
      if (failedAt !== null && time < failedAt) { failedAt = null; failure = null; }
      if (failedAt !== null && time - failedAt < RETRY_MS) {
        try { return Promise.resolve(retained(time, failure)); } catch (error) { return Promise.reject(error); }
      }
      attemptedAt = iso(time);
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = startTimer(() => { controller.abort(); reject(new Error("City water request timed out")); }, TIMEOUT_MS);
      });
      const get = async (url, mode) => readText(await fetchImpl(url, {
        method: "GET", mode, credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal,
      }));
      const request = (async () => {
        if (!local) {
          const [alignmentText, scenesText] = await Promise.all([get(ALIGNMENT_URL, "same-origin"), get(SCENES_URL, "same-origin")]);
          const alignment = createAlignment(JSON.parse(alignmentText));
          const count = JSON.parse(scenesText)?.water_source?.citywide_records;
          if (!Number.isSafeInteger(count) || count < 1 || count >= MAX_FEATURES) throw new Error("Invalid saved City register count");
          local = alignment; rawCount = count;
        }
        if (controller.signal.aborted) throw new Error("City water request timed out");
        const records = parse(await get(requestURL(), "cors"));
        if (rawCount && records.length < rawCount * .5) throw new Error("The City fountain register unexpectedly lost more than half its records");
        const fetched = now();
        if (!Number.isFinite(fetched) || controller.signal.aborted || fetched < time || fetched - time > TIMEOUT_MS) {
          throw new Error("City water request timed out or clock changed");
        }
        const checkedAt = iso(fetched);
        const points = mapRecords(records, local, checkedAt);
        return { count: records.length, payload: { mode: "live", status: "current", checked_at: checkedAt,
          last_attempt_at: attemptedAt, updating: false, refresh_seconds: REFRESH_MS / 1000,
          max_age_seconds: DISPLAY_MS / 1000, points, available_count: points.length, error: null } };
      })();
      pending = Promise.race([request, timeout]).then(({ payload, count }) => {
        lastGood = payload; rawCount = count; failedAt = null; failure = null;
        return clone(payload);
      }, error => {
        const failed = now(); failedAt = Number.isFinite(failed) ? failed : time; failure = error;
        return retained(failedAt, error);
      }).finally(() => { controller.abort(); stopTimer(timer); pending = null; });
      return pending;
    }
    return Object.freeze({ fetch: fetchWater, getState: () => ({ pending: Boolean(pending),
      checked_at: lastGood?.checked_at || null, valid_until: lastGood ? iso(Date.parse(lastGood.checked_at) + DISPLAY_MS) : null,
      failed_at: failedAt === null ? null : iso(failedAt), raw_count: rawCount }) });
  }

  const api = { requestURL, parseRegister, parseCollection, lv95ToWgs84, createAlignment, mapRecords, readText, createClient };
  if (typeof module !== "undefined" && module.exports) module.exports = Object.freeze(api);
  else root.WaterBackup = createClient();
})(typeof window !== "undefined" ? window : globalThis);
