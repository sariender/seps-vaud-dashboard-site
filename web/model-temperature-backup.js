/* Direct browser backup for the identical hourly ICON CH1 map request. */
(function (root) {
  "use strict";
  const API_URL = "https://api.open-meteo.com/v1/forecast";
  const ALIGNMENT_URL = "assets/maps/water-alignment.json";
  const REFRESH_MS = 3_600_000;
  const DISPLAY_MS = 3_680_000;
  const TIMEOUT_MS = 20_000;
  const RETRY_MS = 60_000;
  const MAX_BYTES = 2_000_000;
  const CONDITION_LOCATION = Object.freeze({ longitude: 6.627694, latitude: 46.507889 });
  const WEATHER_CODES = new Set([0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57,
    61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 97, 99]);
  const SOURCE = Object.freeze({
    name: "Open-Meteo · MeteoSwiss ICON CH1",
    url: "https://open-meteo.com/en/docs/meteoswiss-api",
    model: "meteoswiss_icon_ch1", resolution_m: 1000, elevation_adjustment: false,
    attribution_url: "https://open-meteo.com/", licence: "CC BY 4.0",
  });
  const clone = value => JSON.parse(JSON.stringify(value));
  const iso = value => new Date(Math.floor(value / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

  function number(value, low, high, label) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < low || value > high) {
      throw new Error(`Invalid map-temperature ${label}`);
    }
    return value;
  }

  function samplingPoints(alignment) {
    if (!record(alignment) || !record(alignment.origin) || !Array.isArray(alignment.triangles)) {
      throw new Error("Invalid map-temperature alignment");
    }
    const origin = alignment.origin;
    const eastScale = number(origin.east_scale, 1, 200_000, "east scale");
    const northScale = number(origin.north_scale, 1, 200_000, "north scale");
    const longitude = number(origin.longitude, -180, 180, "origin longitude");
    const latitude = number(origin.latitude, -90, 90, "origin latitude");
    const ground = alignment.triangles.flatMap(triangle => {
      if (!record(triangle) || !Array.isArray(triangle.ground)) throw new Error("Invalid ground controls");
      return triangle.ground;
    });
    if (!ground.length) throw new Error("The map-temperature alignment has no ground controls");
    const east = [], north = [];
    for (const point of ground) {
      if (!Array.isArray(point) || point.length !== 2) throw new Error("Invalid ground control");
      east.push(number(point[0], -100_000, 100_000, "control east"));
      north.push(number(point[1], -100_000, 100_000, "control north"));
    }
    const west = longitude + (Math.min(...east) - 1000) / eastScale;
    const south = latitude + (Math.min(...north) - 1000) / northScale;
    const width = (Math.max(...east) - Math.min(...east) + 2000) / eastScale;
    const height = (Math.max(...north) - Math.min(...north) + 2000) / northScale;
    return Array.from({ length: 49 }, (_, index) => ({
      longitude: Number((west + width * (index % 7) / 6).toFixed(7)),
      latitude: Number((south + height * Math.floor(index / 7) / 6).toFixed(7)),
    }));
  }

  function requestURL(points) {
    return API_URL + "?" + new URLSearchParams({
      latitude: points.map(point => point.latitude).join(","),
      longitude: points.map(point => point.longitude).join(","),
      hourly: "temperature_2m,weather_code,is_day", models: SOURCE.model,
      timezone: "GMT", timeformat: "unixtime", forecast_days: "1",
      cell_selection: "nearest", elevation: points.map(() => "nan").join(","),
    });
  }

  function conditionValues(hourly, index, length) {
    const codes = hourly.weather_code, daylight = hourly.is_day;
    if (!Array.isArray(codes) || !Array.isArray(daylight)
        || codes.length !== length || daylight.length !== length) return null;
    const code = codes[index], day = daylight[index];
    return Number.isInteger(code) && WEATHER_CODES.has(code) && Number.isInteger(day) && (day === 0 || day === 1)
      ? [code, Boolean(day)] : null;
  }

  function cellKey(longitude, latitude) {
    return `${longitude.toFixed(6)},${latitude.toFixed(6)}`;
  }

  function parseResponse(response, requested, now = Date.now()) {
    number(now, -8.64e15, 8.64e15, "clock");
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    const epoch = hour / 1000;
    const rows = Array.isArray(response) ? response : [response];
    if (!Array.isArray(requested) || rows.length !== requested.length) {
      throw new Error("The Open-Meteo location response is incomplete");
    }
    const cells = new Map(), nativeConditions = new Map();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], location = requested[i];
      if (!record(row) || row.error || row.utc_offset_seconds !== 0) {
        throw new Error("Invalid Open-Meteo location response or timezone");
      }
      const longitude = number(row.longitude, -180, 180, "grid longitude");
      const latitude = number(row.latitude, -90, 90, "grid latitude");
      const distance = Math.hypot((longitude - location.longitude) * 76_600,
        (latitude - location.latitude) * 111_320);
      if (!Number.isFinite(distance) || distance > 3000) {
        throw new Error("Open-Meteo returned a grid cell too far from the map");
      }
      const hourly = record(row.hourly) ? row.hourly : {};
      const units = record(row.hourly_units) ? row.hourly_units : {};
      const times = hourly.time, values = hourly.temperature_2m;
      if (units.temperature_2m !== "°C" || units.time !== "unixtime") {
        throw new Error("Unexpected Open-Meteo time or temperature unit");
      }
      if (!Array.isArray(times) || !Array.isArray(values) || times.length !== values.length) {
        throw new Error("Incomplete Open-Meteo hourly arrays");
      }
      if (!times.length || times.some((time, index) => !Number.isSafeInteger(time)
          || (index > 0 && time <= times[index - 1])) || !times.includes(epoch)) {
        throw new Error("Open-Meteo has no temperature for the current forecast hour");
      }
      const index = times.indexOf(epoch);
      const temperature = number(values[index], -80, 65, "temperature");
      const key = cellKey(longitude, latitude);
      if (cells.has(key) && Math.abs(cells.get(key).temperature_c - temperature) > 0.05) {
        throw new Error("Duplicate Open-Meteo cells have inconsistent temperatures");
      }
      cells.set(key, { longitude, latitude, temperature_c: temperature });
      const condition = conditionValues(hourly, index, times.length);
      if (!nativeConditions.has(key)) nativeConditions.set(key, condition);
      else if (JSON.stringify(nativeConditions.get(key)) !== JSON.stringify(condition)) nativeConditions.set(key, null);
    }
    const points = [...cells.values()].sort((a, b) => a.latitude - b.latitude || a.longitude - b.longitude);
    if (points.length < 3) throw new Error("Too few distinct Open-Meteo model cells cover the map");
    const distance = point => Math.hypot((point.longitude - CONDITION_LOCATION.longitude) * 76_600,
      (point.latitude - CONDITION_LOCATION.latitude) * 111_320);
    const nearest = points.reduce((best, point) => distance(point) < distance(best) ? point : best);
    const condition = nativeConditions.get(cellKey(nearest.longitude, nearest.latitude));
    return {
      valid_at: iso(hour), points,
      conditions: condition === null ? null : {
        weather_code: condition[0], is_day: condition[1], longitude: nearest.longitude, latitude: nearest.latitude,
        valid_at: iso(hour), location: "Lausanne · Ouchy", source: SOURCE.name,
      },
      requested_locations: requested.length, grid_cells: points.length,
    };
  }

  // Read streams incrementally so a faulty upstream cannot allocate an unlimited body.
  async function readJSON(response) {
    if (!response.ok) throw new Error(`Model-temperature request failed (HTTP ${response.status})`);
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_BYTES) {
      await response.body?.cancel();
      throw new Error("The model-temperature response exceeded its size limit");
    }
    if (!response.body || typeof response.body.getReader !== "function") {
      throw new Error("The model-temperature response cannot be read safely");
    }
    const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) throw new Error("The model-temperature response exceeded its size limit");
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text);
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  function createClient(options = {}) {
    const fetchImpl = options.fetchImpl || root.fetch.bind(root);
    const now = options.now || (() => Date.now());
    const startTimer = options.setTimeout || root.setTimeout.bind(root);
    const stopTimer = options.clearTimeout || root.clearTimeout.bind(root);
    let requested = null, lastGood = null, pending = null, failedAt = null, failure = null;

    function usable(time) {
      if (!lastGood) return false;
      const fetched = Date.parse(lastGood.fetched_at);
      if (!Number.isFinite(time) || time < fetched) { lastGood = null; return false; }
      return time <= Date.parse(lastGood.valid_until);
    }

    function retained(time, error) {
      if (usable(time)) return { ...clone(lastGood), message: "Map temperature update delayed; retrying hourly." };
      throw error;
    }

    function fetchTemperature() {
      const time = now();
      if (!Number.isFinite(time)) return Promise.reject(new Error("Invalid map-temperature clock"));
      if (usable(time) && time - Date.parse(lastGood.fetched_at) < REFRESH_MS) return Promise.resolve(clone(lastGood));
      if (pending) return pending;
      if (failedAt !== null && time < failedAt) { failedAt = null; failure = null; }
      if (failedAt !== null && time - failedAt < RETRY_MS) {
        try { return Promise.resolve(retained(time, failure)); }
        catch (error) { return Promise.reject(error); }
      }
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = startTimer(() => { controller.abort(); reject(new Error("Model-temperature request timed out")); }, TIMEOUT_MS);
      });
      const request = (async () => {
        if (!requested) {
          const response = await fetchImpl(ALIGNMENT_URL, {
            method: "GET", mode: "same-origin", credentials: "omit", cache: "no-store",
            redirect: "error", signal: controller.signal,
          });
          requested = samplingPoints(await readJSON(response));
        }
        if (controller.signal.aborted) throw new Error("Model-temperature request timed out");
        const response = await fetchImpl(requestURL(requested), {
          method: "GET", mode: "cors", credentials: "omit", cache: "no-store",
          redirect: "error", signal: controller.signal,
        });
        const body = await readJSON(response);
        const fetched = now();
        if (controller.signal.aborted || fetched < time) throw new Error("Model-temperature clock changed during request");
        const parsed = parseResponse(body, requested, fetched);
        return { mode: "live", status: "live", variable: "temperature_2m", unit: "°C", source: { ...SOURCE },
          ...parsed, fetched_at: iso(fetched), valid_until: iso(fetched + DISPLAY_MS),
          refresh_seconds: REFRESH_MS / 1000, message: null };
      })();
      pending = Promise.race([request, timeout]).then(payload => {
        lastGood = payload; failedAt = null; failure = null;
        return clone(payload);
      }, error => {
        failedAt = now(); failure = error;
        return retained(failedAt, error);
      }).finally(() => { stopTimer(timer); pending = null; });
      return pending;
    }

    return Object.freeze({ fetch: fetchTemperature, getState: () => ({
      pending: Boolean(pending), failed_at: failedAt === null ? null : iso(failedAt),
      fetched_at: lastGood?.fetched_at || null, valid_until: lastGood?.valid_until || null,
    }) });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = Object.freeze({ SOURCE, samplingPoints, requestURL, parseResponse, readJSON, createClient });
  } else {
    root.ModelTemperatureBackup = createClient();
  }
})(typeof window !== "undefined" ? window : globalThis);
