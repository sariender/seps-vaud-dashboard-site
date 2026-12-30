import { createLWBGT, version } from "lwbgt";

let ready = null;
function load() {
  if (!ready) {
    ready = createLWBGT().catch(error => {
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
  const input = {
    year: end.getUTCFullYear(), month: end.getUTCMonth() + 1, day: end.getUTCDate(),
    hour: end.getUTCHours(), minute: end.getUTCMinutes(), gmt_offset_hours: 0,
    averaging_minutes: 10, urban: 1,
    latitude_deg_north: 46.512283, longitude_deg_east: 6.667517,
    air_temperature_c: reading(observation, "air_temperature_c", -80, 65),
    relative_humidity_percent: reading(observation, "relative_humidity_percent", 0, 100),
    wind_speed_m_s: reading(observation, "wind_speed_m_s", 0, 300 / 3.6),
    solar_w_m2: reading(observation, "solar_w_m2", 0, 1600),
    pressure_hpa: reading(observation, "pressure_hpa", 500, 1100),
    wind_height_m: 10, vertical_temperature_difference_c: 1,
  };
  const kernel = await load();
  const { status, wbgt_c } = kernel.calculate(input, { kernel: "v1" });
  if (status !== 0 || !Number.isFinite(wbgt_c) || wbgt_c < -80 || wbgt_c > 80)
    throw new Error("Liljegren calculation did not produce a valid WBGT.");
  return wbgt_c;
}

globalThis.WBGTBrowser = Object.freeze({ calculate, createKernel: createLWBGT, version });
