/* Direct browser recovery using the same Pully observations and WBGT kernel. */
(function (root) {
  "use strict";
  const WEATHER_URL = "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/puy/ogd-smn_puy_t_now.csv";
  const REFRESH_MS = 3_600_000;
  const DISPLAY_MS = 3_680_000;
  const SOURCE_MAX_AGE_MS = 1_800_000;
  const TIMEOUT_MS = 20_000;
  const RETRY_MS = 60_000;
  const MAX_BYTES = 2_000_000;
  const clone = value => JSON.parse(JSON.stringify(value));
  const iso = value => new Date(Math.floor(value / 1000) * 1000).toISOString().replace(".000Z", "Z");

  function timestamp(value) {
    if (typeof value !== "string") throw new Error("Invalid observation timestamp");
    const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4}) (\d{1,2}):(\d{1,2})$/.exec(value.trim());
    if (!match) throw new Error("Invalid observation timestamp");
    const [day, month, year, hour, minute] = match.slice(1).map(Number);
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
      throw new Error("Invalid observation timestamp");
    }
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, 0, 0);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      throw new Error("Invalid observation timestamp");
    }
    return date.getTime();
  }

  // Support quoted semicolons, line breaks and escaped quotes, as csv.DictReader does.
  function csvRows(text) {
    if (typeof text !== "string") throw new Error("Invalid Pully CSV response");
    const rows = [], row = [];
    let field = "", quoted = false, closed = false;
    text = text.replace(/^\uFEFF+/, "");
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (quoted) {
        if (char === '"') {
          if (text[index + 1] === '"') { field += '"'; index++; }
          else { quoted = false; closed = true; }
        } else field += char;
      } else if (char === '"' && !field && !closed) quoted = true;
      else if (char === ";") { row.push(field); field = ""; closed = false; }
      else if (char === "\n" || char === "\r") {
        if (row.length || field || closed) { row.push(field); rows.push(row.splice(0)); }
        field = ""; closed = false;
        if (char === "\r" && text[index + 1] === "\n") index++;
      } else {
        if (closed) throw new Error("Invalid quoted Pully CSV field");
        field += char;
      }
    }
    if (quoted) throw new Error("Incomplete quoted Pully CSV field");
    if (row.length || field || closed) { row.push(field); rows.push(row); }
    return rows;
  }

  function reading(value, low, high, label) {
    if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) {
      throw new Error(`Missing or invalid ${label}`);
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < low || number > high) throw new Error(`Missing or implausible ${label}`);
    return number;
  }

  function parseObservation(text, now = Date.now()) {
    if (!Number.isFinite(now)) throw new Error("Invalid observation clock");
    const [header = [], ...rows] = csvRows(text);
    const observations = rows.map(values => {
      const record = Object.create(null);
      header.forEach((name, index) => { record[name] = values[index]; });
      return record;
    }).filter(row => row.station_abbr?.trim() === "PUY");
    if (!observations.length) throw new Error("No Pully observations were returned");
    const dated = observations.map(row => ({ row, time: timestamp(row.reference_timestamp) }))
      .sort((a, b) => b.time - a.time);
    if (dated[0].time > now) throw new Error("Observation timestamp is in the future");
    for (const { row, time } of dated) {
      try {
        return {
          observed_at: iso(time),
          air_temperature_c: reading(row.tre200s0, -80, 65, "tre200s0"),
          relative_humidity_percent: reading(row.ure200s0, 0, 100, "ure200s0"),
          wind_speed_m_s: reading(row.fu3010z0, 0, 300, "fu3010z0") / 3.6,
          solar_w_m2: reading(row.gre000z0, 0, 1600, "gre000z0"),
          pressure_hpa: reading(row.prestas0, 500, 1100, "prestas0"),
        };
      } catch { /* Ignore the entire incomplete row, never mix timestamps. */ }
    }
    throw new Error("No complete valid Pully observations were returned");
  }

  function classifyRisk(wbgt) {
    if (typeof wbgt !== "number" || !Number.isFinite(wbgt)) throw new Error("WBGT must be finite");
    for (const [upper, id, label, level] of [
      [21, "low", "Low heat stress", 0], [25, "caution", "Caution", 1],
      [28, "warning", "Warning", 2], [31, "severe", "Severe warning", 3],
      [Infinity, "danger", "Danger", 4],
    ]) if (wbgt < upper) return { id, label, level };
    throw new Error("Invalid WBGT");
  }

  async function readText(response) {
    if (!response.ok) throw new Error(`Weather request failed (HTTP ${response.status})`);
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_BYTES) {
      await response.body?.cancel();
      throw new Error("The weather response exceeded its size limit");
    }
    if (!response.body || typeof response.body.getReader !== "function") throw new Error("The weather response cannot be read safely");
    const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) throw new Error("The weather response exceeded its size limit");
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
    const calculate = options.calculate || (observation => {
      if (typeof root.WBGTBrowser?.calculate !== "function") throw new Error("The WBGT calculation is unavailable");
      return root.WBGTBrowser.calculate(observation);
    });
    let lastGood = null, pending = null, failedAt = null, failure = null;

    function usable(time) {
      if (!lastGood) return false;
      const fetched = Date.parse(lastGood.fetched_at);
      if (!Number.isFinite(time) || time < fetched) { lastGood = null; return false; }
      return time <= Date.parse(lastGood.valid_until);
    }

    function retained(time, error) {
      if (usable(time)) return { ...clone(lastGood), message: "Weather update delayed; retrying automatically." };
      throw error;
    }

    function fetchWeather() {
      const started = now();
      if (!Number.isFinite(started)) return Promise.reject(new Error("Invalid weather clock"));
      if (usable(started) && started - Date.parse(lastGood.fetched_at) < REFRESH_MS) return Promise.resolve(clone(lastGood));
      if (pending) return pending;
      if (failedAt !== null && started < failedAt) { failedAt = null; failure = null; }
      if (failedAt !== null && started - failedAt < RETRY_MS) {
        try { return Promise.resolve(retained(started, failure)); }
        catch (error) { return Promise.reject(error); }
      }
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = startTimer(() => { controller.abort(); reject(new Error("Weather request timed out")); }, TIMEOUT_MS);
      });
      const request = (async () => {
        const response = await fetchImpl(WEATHER_URL, {
          method: "GET", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal,
        });
        const text = await readText(response);
        if (controller.signal.aborted) throw new Error("Weather request timed out");
        const observation = parseObservation(text, now());
        const sourceTime = Date.parse(observation.observed_at);
        if (now() - sourceTime > SOURCE_MAX_AGE_MS) throw new Error("The last Pully observation is out of date");
        observation.wbgt_c = await calculate(clone(observation));
        const fetched = now();
        if (controller.signal.aborted || !Number.isFinite(fetched) || fetched < started) throw new Error("Weather clock changed during request");
        if (typeof observation.wbgt_c !== "number" || !Number.isFinite(observation.wbgt_c)
            || observation.wbgt_c < -80 || observation.wbgt_c > 80) throw new Error("Liljegren calculation did not produce a valid WBGT");
        const sourceAge = fetched - sourceTime;
        if (sourceAge < 0 || sourceAge > SOURCE_MAX_AGE_MS) throw new Error("The last Pully observation is out of date");
        return {
          mode: "live", refresh_seconds: REFRESH_MS / 1000, status: "live", station: { id: "PUY", name: "Pully" },
          observation, fetched_at: iso(fetched), risk: classifyRisk(observation.wbgt_c), message: null,
          valid_until: iso(fetched + DISPLAY_MS), expires_at: iso(fetched + DISPLAY_MS + REFRESH_MS),
        };
      })();
      pending = Promise.race([request, timeout]).then(payload => {
        lastGood = payload; failedAt = null; failure = null;
        return clone(payload);
      }, error => {
        const time = now();
        failedAt = Number.isFinite(time) ? time : started; failure = error;
        return retained(time, error);
      }).finally(() => { stopTimer(timer); pending = null; });
      return pending;
    }

    return Object.freeze({ fetch: fetchWeather, getState: () => ({
      pending: Boolean(pending), failed_at: failedAt === null ? null : iso(failedAt),
      fetched_at: lastGood?.fetched_at || null, valid_until: lastGood?.valid_until || null,
      observed_at: lastGood?.observation.observed_at || null,
    }) });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = Object.freeze({ WEATHER_URL, parseObservation, classifyRisk, csvRows, timestamp, readText, createClient });
  } else root.WeatherBackup = createClient();
})(typeof window !== "undefined" ? window : globalThis);
