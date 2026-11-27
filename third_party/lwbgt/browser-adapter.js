/* Dashboard adapter by sariender. Appended by scripts/build_wbgt_browser.py. */
(function (root, factory) {
  "use strict";
  let ready = null;
  function load() {
    if (!ready) {
      ready = Promise.resolve().then(() => factory()).catch(error => {
        ready = null;
        throw error;
      });
    }
    return ready;
  }

  function reading(observation, field, minimum, maximum) {
    const value = observation[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum)
      throw new TypeError("Invalid WBGT input: " + field);
    return value;
  }

  async function calculate(observation) {
    if (!observation || typeof observation !== "object")
      throw new TypeError("A complete weather observation is required.");
    const stamp = observation.observed_at;
    if (typeof stamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(stamp))
      throw new TypeError("WBGT observation time must be ISO UTC.");
    const end = new Date(stamp);
    if (!Number.isFinite(end.getTime()) || end.toISOString().slice(0, 19) !== stamp.slice(0, 19))
      throw new TypeError("Invalid WBGT observation time.");
    const temperature = reading(observation, "air_temperature_c", -80, 65);
    const humidity = reading(observation, "relative_humidity_percent", 0, 100);
    const wind = reading(observation, "wind_speed_m_s", 0, 300 / 3.6);
    const solar = reading(observation, "solar_w_m2", 0, 1600);
    const pressure = reading(observation, "pressure_hpa", 500, 1100);
    const kernel = await load();
    const value = kernel._dashboard_wbgt(
      end.getUTCFullYear(), end.getUTCMonth() + 1, end.getUTCDate(),
      end.getUTCHours(), end.getUTCMinutes(), 0, 10, 1,
      46.512283, 6.667517, solar, pressure, temperature, humidity, wind, 10, 1
    );
    if (!Number.isFinite(value) || value < -80 || value > 80)
      throw new Error("Liljegren calculation did not produce a valid WBGT.");
    return value;
  }

  const api = Object.freeze({ calculate, createKernel: factory, version: "1.2.1" });
  root.WBGTBrowser = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis === "object" ? globalThis : this, WBGTKernel);
