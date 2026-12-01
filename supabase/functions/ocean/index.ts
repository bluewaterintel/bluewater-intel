import { NetCDFReader } from "npm:netcdfjs";
import { ERDDAP_COASTWATCH, ERDDAP_HEADERS, fetchNoaa } from "../_shared/erddap.ts";
import { pickPointWeather } from "./pick-point-weather.ts";
import { fetchDemMosaicRows } from "./cudem-mosaic.ts";

// ============================================================================
// Bluewater Intel — Milestone 4: ocean data proxy
// Supabase Edge Function (Deno). Deploy: supabase functions deploy ocean
//
// PURPOSE: fetch REAL ocean data from FREE government sources, normalize it to a
// common shape WITH the real observation timestamp, and cache it. The browser
// can't call these sources directly (CORS, rate limits), so this proxy does.
//
// GOVERNING PRINCIPLE: this returns only real values with their real observedAt
// time. It NEVER fabricates a value. If a source has no data for a point/time,
// the field is returned as null with observedAt null — the client's freshness
// model decides what to do (use/aging/drop) and the algorithm degrades
// gracefully. No synthetic fallback anywhere.
//
// SOURCES (all free):
//   • NDBC buoys (point obs: wind, waves, water temp, pressure) via the
//     real-time .txt feeds. Nearest buoy to the requested point is used.
//   • NOAA CoastWatch ERDDAP (gridded SST, chlorophyll) via griddap .json.
//   • NOAA RTOFS surface currents (ESPC-D-V02 / HYCOM NCSS) — u/v at the
//     surface; global 1/12° nowcast + forecast. CoastWatch ERDDAP RTOFS
//     datasets currently 404, so we subset via HYCOM THREDDS NCSS (same model).
//   • Bathymetry: NOAA CUDEM / BlueTopo mosaic (every US coast) with ETOPO
//     1-arcmin global fallback when that mosaic returns nothing.
//
// NOTE: dataset IDs and station lists are configured below and WILL need
// verification/tuning against live ERDDAP when you deploy (dataset IDs change,
// and you may prefer a different SST product). Marked clearly.
// ============================================================================

// This is a PUBLIC read-only data proxy: no cookies, no credentialed requests,
// and only a publishable anon key. So we allow ALL origins ("*") rather than
// matching against ALLOWED_ORIGINS. Origin-matching previously broke real users
// on www./mobile-webview origins — the browser rejected the mismatched
// Access-Control-Allow-Origin and every ocean fetch failed (blank header, no
// wind/currents/altimetry, depth-only bite map). "*" is safe here and can't
// regress across hostnames.
function corsHeaders(_origin?: string | null) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
}

const json = (body: unknown, cors: Record<string, string>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// ── Config (VERIFY dataset IDs against live ERDDAP before production) ─────────
// Per-dataset ERDDAP base URLs: NOAA hosts these products on different ERDDAP
// servers, and the old coastwatch.pfeg.noaa.gov entries now 302-redirect to
// coastwatch.noaa.gov for some products. Point each dataset at its canonical host
// directly so we don't depend on redirects.
const SST_ERDDAP = Deno.env.get("SST_ERDDAP") ?? "https://coastwatch.pfeg.noaa.gov/erddap/griddap";
// Same griddap ids on coastwatch.noaa.gov and polarwatch.noaa.gov. Prefer
// coastwatch (valid TLS); fetchNoaa falls back to PolarWatch on 403 / errors.
const CHL_ERDDAP = Deno.env.get("CHL_ERDDAP") ?? ERDDAP_COASTWATCH;
// SST: JPL MUR, daily, global ~1km — reliable coverage, ~1-day latency.
// (The previous default, nesdisGeoPolarSSTN5SQNRT, has been retired from CoastWatch
// ERDDAP and now 404s, which returned null SST for every point and left the heat
// map empty.) Override with the SST_DATASET/SST_VAR secrets if you prefer another
// product; verify the dataset id + var name on the ERDDAP dataset page on deploy.
const SST_DATASET = Deno.env.get("SST_DATASET") ?? "jplMURSST41";
const SST_VAR = Deno.env.get("SST_VAR") ?? "analysed_sst"; // verify exact var name on the dataset page
// MUR SST is gridded by [time][lat][lng] — no altitude dimension.
const SST_HAS_ALTITUDE = (Deno.env.get("SST_HAS_ALTITUDE") ?? "false") === "true";
// Chlorophyll: NOAA CoastWatch VIIRS NPP+NOAA-20 NEAR-REAL-TIME, GAP-FILLED
// (DINEOF) daily, real observed chlor_a. We deliberately use the NRT gap-filled
// product, not the science-quality one: the SQ feed (noaacwNPPVIIRSSQchlaDaily)
// lags ~10 days at the source, which made the bite score's chlorophyll a week+
// stale. This NRT DINEOF product publishes within ~3 days AND is gap-filled (no
// cloud holes), so a single latest slice is spatially complete — fresher data and
// a far smaller request than multi-day cloud compositing. Gridded by
// [time][altitude][lat][lng], so the point query MUST include an altitude index.
// Override via the CHL_DATASET/CHL_VAR/CHL_HAS_ALTITUDE secrets.
const CHL_DATASET = Deno.env.get("CHL_DATASET") ?? "noaacwNPPN20VIIRSDINEOFDaily";
const CHL_VAR = Deno.env.get("CHL_VAR") ?? "chlor_a";
const CHL_HAS_ALTITUDE = (Deno.env.get("CHL_HAS_ALTITUDE") ?? "true") === "true";
// The gap-filled product can stall for a week or more (Nov 2026: stuck on
// Nov 3 for ten days) while the single-satellite VIIRS dailies stay ~2 days
// behind. Past this age, use a short composite of those dailies instead.
// Both share one 0.0375° lattice and carry an altitude index.
const CHL_PRIMARY_MAX_AGE_H = Number(Deno.env.get("CHL_PRIMARY_MAX_AGE_H") ?? "96");
const CHL_FALLBACK_DATASETS = (Deno.env.get("CHL_FALLBACK_DATASETS") ?? "noaacwNPPVIIRSchlaDaily,noaacwN20VIIRSchlaDaily")
  .split(",").map((s) => s.trim()).filter(Boolean);
const CHL_FALLBACK_STEP_DEG = 0.0375;
const CHL_FALLBACK_LOOKBACK = Number(Deno.env.get("CHL_FALLBACK_LOOKBACK") ?? "3");
const OPEN_METEO_FORECAST = "https://api.open-meteo.com/v1/forecast";
const OPEN_METEO_MARINE = "https://marine-api.open-meteo.com/v1/marine";
const OPEN_METEO_ELEVATION = "https://api.open-meteo.com/v1/elevation";
// ETOPO 1-arcmin global relief (real bathymetry) via NOAA CoastWatch ERDDAP.
// altitude is metres relative to sea level (negative = below sea level).
const ETOPO_ERDDAP = Deno.env.get("ETOPO_ERDDAP") ?? "https://coastwatch.pfeg.noaa.gov/erddap/griddap";
const ETOPO_DATASET = Deno.env.get("ETOPO_DATASET") ?? "etopo180";
const ETOPO_STEP_DEG = 1 / 60; // native ~1 arcmin grid step
// NOAA CoastWatch BLENDED altimetry (multi-mission NRT, ~1-2 day latency).
// Two sibling datasets on the same 0.25° grid: sla (m) from the SSH product,
// u_current/v_current (m/s geostrophic) from the currents product. The older
// nesdisSSH1day (pfeg host) stopped updating in March 2026 — do not use it.
// BLENDED SSH + geostrophic currents — same hosts as chlorophyll (see CHL_ERDDAP).
const ALTIMETRY_ERDDAP = Deno.env.get("ALTIMETRY_ERDDAP") ?? ERDDAP_COASTWATCH;
const ALTIMETRY_SSH_DATASET = "noaacwBLENDEDsshDaily";
const ALTIMETRY_CUR_DATASET = "noaacwBLENDEDNRTcurrentsDaily";
const ALTIMETRY_STEP = 0.25;
// RTOFS (Real-Time Ocean Forecast System) — operational ESPC-D-V02 on HYCOM.
const RTOFS_NCSS = Deno.env.get("RTOFS_NCSS")
  ?? "https://ncss.hycom.org/thredds/ncss/grid/FMRC_ESPC-D-V02_uv3z/FMRC_ESPC-D-V02_uv3z_best.ncd";
const RTOFS_SST_NCSS = Deno.env.get("RTOFS_SST_NCSS")
  ?? "https://ncss.hycom.org/thredds/ncss/grid/FMRC_ESPC-D-V02_t3z/FMRC_ESPC-D-V02_t3z_best.ncd";
const RTOFS_SSH_NCSS = Deno.env.get("RTOFS_SSH_NCSS")
  ?? "https://ncss.hycom.org/thredds/ncss/grid/FMRC_ESPC-D-V02_ssh/FMRC_ESPC-D-V02_ssh_best.ncd";
const RTOFS_DODS = Deno.env.get("RTOFS_DODS")
  ?? "https://tds.hycom.org/thredds/dodsC/FMRC_ESPC-D-V02_uv3z/FMRC_ESPC-D-V02_uv3z_best.ncd";
const RTOFS_NATIVE_STEP = 1 / 12; // ~0.0833° native grid
const RTOFS_FILL = 1.26765e30;
const MS_TO_KT = 1.943844;

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return typeof n === "number" && isFinite(n) ? n : null;
};

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

// ── NDBC: nearest active buoy point observation ──────────────────────────────
// Real-time per-station feed: https://www.ndbc.noaa.gov/data/realtime2/<ID>.txt
// First two lines are headers; the first data row is the latest observation.
// Columns (stdmet): YY MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES ATMP WTMP ...
// A configurable station list keyed by rough region keeps us to buoys that exist.
// VERIFY/EXPAND this list for your coverage area before production.
const BUOYS: { id: string; lat: number; lng: number }[] = [
  { id: "44025", lat: 40.25, lng: -73.16 }, // Long Island
  { id: "44065", lat: 40.37, lng: -73.70 }, // NY Harbor entrance
  { id: "44009", lat: 38.46, lng: -74.70 }, // Delaware Bay
  { id: "44100", lat: 36.26, lng: -75.59 }, // Duck, NC (Outer Banks)
  { id: "44095", lat: 35.75, lng: -75.33 }, // Oregon Inlet, NC
  { id: "41120", lat: 35.258, lng: -75.285 }, // Cape Hatteras East, NC
  { id: "41025", lat: 35.026, lng: -75.40 }, // Diamond Shoals, NC
  { id: "44014", lat: 36.61, lng: -74.84 }, // Virginia Beach
  { id: "41001", lat: 34.72, lng: -72.32 }, // E of Cape Hatteras
  { id: "41002", lat: 31.76, lng: -74.84 }, // S Hatteras
  { id: "41008", lat: 31.40, lng: -80.87 }, // Grays Reef GA
  { id: "41009", lat: 28.52, lng: -80.18 }, // Canaveral FL
  { id: "41010", lat: 28.88, lng: -78.49 }, // Canaveral East
  { id: "42036", lat: 28.50, lng: -84.52 }, // W Florida shelf
  { id: "42013", lat: 27.17, lng: -82.92 }, // Tampa/Venice nearshore
];

// Parse one NDBC realtime feed into a per-field record (fields null if "MM").
// Station-keyed (no point distance here) so the result can be cached and shared.
type BuoyRec = {
  id: string; observedAtMs: number;
  wind: { value: number | null; dir: number | null; observedAtMs: number | null };
  waves: { value: number | null; periodS?: number | null; observedAtMs: number | null };
  waterTemp: { value: number | null; observedAtMs: number | null };
  airTemp: { value: number | null; observedAtMs: number | null };
  pressure: { value: number | null; observedAtMs: number | null };
  barometer: { value: number | null; observedAtMs: number | null };
};
async function fetchBuoyRaw(id: string): Promise<BuoyRec | null> {
  try {
    const r = await fetch(`https://www.ndbc.noaa.gov/data/realtime2/${id}.txt`, { signal: AbortSignal.timeout(8000), headers: ERDDAP_HEADERS });
    if (!r.ok) return null;
    const text = await r.text();
    const lines = text.split("\n").filter((l) => l && !l.startsWith("#"));
    if (!lines.length) return null;
    const rows = lines.map((line) => {
      const c = line.trim().split(/\s+/);
      const [YY, MM, DD, hh, mm] = [c[0], c[1], c[2], c[3], c[4]].map((x) => parseInt(x, 10));
      const observedAtMs = Date.UTC(YY, MM - 1, DD, hh, mm);
      return {
        c, observedAtMs,
        pres: num(c[12]),
        ptdy: num(c[17]),
      };
    }).filter((row) => isFinite(row.observedAtMs));
    if (!rows.length) return null;
    const latest = rows[0];
    const c = latest.c;
    const observedAtMs = latest.observedAtMs;
    const mps = num(c[6]), wvhtM = num(c[8]), dpd = num(c[9]), pres = latest.pres, atmpC = num(c[13]), wtmpC = num(c[14]), wdir = num(c[5]);
    const targetTrendMs = observedAtMs - 24 * 3600 * 1000;
    let trend: number | null = null;
    if (pres != null) {
      const historic = rows
        .filter((row) => row.pres != null && row.observedAtMs <= observedAtMs - 18 * 3600 * 1000)
        .sort((a, b) => Math.abs(a.observedAtMs - targetTrendMs) - Math.abs(b.observedAtMs - targetTrendMs))[0];
      if (historic?.pres != null) trend = Math.round((pres - historic.pres) * 10) / 10;
    }
    if (trend == null && latest.ptdy != null) trend = latest.ptdy;
    return {
      id, observedAtMs,
      wind: mps != null ? { value: Math.round(mps * 1.943844 * 10) / 10, dir: wdir, observedAtMs } : { value: null, dir: null, observedAtMs: null }, // kt
      waves: wvhtM != null ? { value: Math.round(wvhtM * 3.28084 * 10) / 10, periodS: dpd, observedAtMs } : { value: null, observedAtMs: null }, // ft
      waterTemp: wtmpC != null ? { value: Math.round((wtmpC * 9 / 5 + 32) * 10) / 10, observedAtMs } : { value: null, observedAtMs: null }, // F
      airTemp: atmpC != null ? { value: Math.round((atmpC * 9 / 5 + 32) * 10) / 10, observedAtMs } : { value: null, observedAtMs: null }, // F
      // hPa pressure trend, preferably latest minus ~24h-ago pressure; falls back
      // to NDBC PTDY when there is not enough history in the realtime feed.
      pressure: trend != null ? { value: trend, observedAtMs } : { value: null, observedAtMs: null },
      barometer: pres != null ? { value: pres, observedAtMs } : { value: null, observedAtMs: null },
    };
  } catch {
    return null;
  }
}

// Per-station buoy cache (10 min). The heat map fans out ~60 ocean calls, each
// needing the nearest buoys; without caching that's hundreds of NDBC requests in a
// burst and the feed rate-limits us (wind/waves come back empty on the first
// render). Promise-keyed so concurrent cold-start calls share ONE fetch per station.
const buoyCache = new Map<string, { atMs: number; p: Promise<BuoyRec | null> }>();
function getBuoyCached(id: string): Promise<BuoyRec | null> {
  const now = Date.now();
  const hit = buoyCache.get(id);
  if (hit && now - hit.atMs < 10 * 60 * 1000) return hit.p;
  const p = fetchBuoyRaw(id);
  buoyCache.set(id, { atMs: now, p });
  return p;
}

function nmBetween(la1: number, lo1: number, la2: number, lo2: number) {
  const R = 3440.065, toR = (d: number) => (d * Math.PI) / 180;
  const dLa = toR(la2 - la1), dLo = toR(lo2 - lo1);
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(toR(la1)) * Math.cos(toR(la2)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

type ModelWindRec = {
  observedAtMs: number | null;
  forecastHour: number;
  wind: { value: number | null; dir: number | null; gustKts: number | null; observedAtMs: number | null };
  airTemp: { value: number | null; observedAtMs: number | null };
  /** 24h pressure change (hPa), same semantics as NDBC PTDY / buoy trend. */
  pressure: { value: number | null; observedAtMs: number | null };
  /** Absolute surface pressure (hPa) at the forecast valid time. */
  barometer: { value: number | null; observedAtMs: number | null };
  source: string;
};
type MarineRec = {
  observedAtMs: number | null;
  forecastHour: number;
  waves: { value: number | null; periodS?: number | null; dir?: number | null; observedAtMs: number | null };
  source: string;
};
const modelWindCache = new Map<string, { atMs: number; p: Promise<ModelWindRec> }>();
const marineCache = new Map<string, { atMs: number; p: Promise<MarineRec> }>();
function nearestHourlyIndex(times: string[], targetMs: number) {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < times.length; i++) {
    const ms = Date.parse(times[i] + (times[i].endsWith("Z") ? "" : "Z"));
    const d = Math.abs(ms - targetMs);
    if (isFinite(ms) && d < bestD) { bestD = d; best = i; }
  }
  return best;
}
async function fetchModelWind(lat: number, lng: number, hoursAhead = 0): Promise<ModelWindRec> {
  const hour = Math.round(clamp(hoursAhead, 0, 96) / 3) * 3;
  const k = `${lat.toFixed(2)},${lng.toFixed(2)},${hour}`;
  const now = Date.now();
  const hit = modelWindCache.get(k);
  if (hit && now - hit.atMs < 20 * 60 * 1000) return hit.p;
  const p = (async () => {
    // gfs_seamless: HRRR 3-km where available (CONUS, 0–48h), GFS elsewhere.
    // NOT gfs_hrrr — that is HRRR-only and returns null offshore / beyond 48h.
    const url = `${OPEN_METEO_FORECAST}?latitude=${lat}&longitude=${lng}`
      + "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,surface_pressure"
      + "&wind_speed_unit=kn&temperature_unit=fahrenheit&timezone=UTC&forecast_days=5"
      + "&models=gfs_seamless";
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(7000), headers: ERDDAP_HEADERS });
      if (!r.ok) throw new Error(`open-meteo ${r.status}`);
      const d = await r.json();
      const times: string[] = d?.hourly?.time ?? [];
      const targetMs = Date.now() + hour * 3600000;
      const idx = times.length ? nearestHourlyIndex(times, targetMs) : -1;
      const idx24 = times.length ? nearestHourlyIndex(times, targetMs - 24 * 3600000) : -1;
      const observedAtMs = idx >= 0 ? Date.parse(times[idx] + "Z") : null;
      const speed = idx >= 0 ? num(d?.hourly?.wind_speed_10m?.[idx]) : null;
      const dir = idx >= 0 ? num(d?.hourly?.wind_direction_10m?.[idx]) : null;
      const gust = idx >= 0 ? num(d?.hourly?.wind_gusts_10m?.[idx]) : null;
      const air = idx >= 0 ? num(d?.hourly?.temperature_2m?.[idx]) : null;
      const pres = idx >= 0 ? num(d?.hourly?.surface_pressure?.[idx]) : null;
      const pres24 = idx24 >= 0 ? num(d?.hourly?.surface_pressure?.[idx24]) : null;
      const trend = (pres != null && pres24 != null) ? Math.round((pres - pres24) * 10) / 10 : null;
      return {
        observedAtMs,
        forecastHour: hour,
        wind: speed != null && dir != null
          ? { value: Math.round(speed * 10) / 10, dir, gustKts: gust != null ? Math.round(gust * 10) / 10 : null, observedAtMs }
          : { value: null, dir: null, gustKts: null, observedAtMs: null },
        airTemp: air != null ? { value: Math.round(air * 10) / 10, observedAtMs } : { value: null, observedAtMs: null },
        pressure: trend != null ? { value: trend, observedAtMs } : { value: null, observedAtMs: null },
        barometer: pres != null ? { value: Math.round(pres * 10) / 10, observedAtMs } : { value: null, observedAtMs: null },
        source: "open-meteo-gfs_seamless",
      };
    } catch {
      return {
        observedAtMs: null,
        forecastHour: hour,
        wind: { value: null, dir: null, gustKts: null, observedAtMs: null },
        airTemp: { value: null, observedAtMs: null },
        pressure: { value: null, observedAtMs: null },
        barometer: { value: null, observedAtMs: null },
        source: "open-meteo-gfs_seamless",
      };
    }
  })();
  modelWindCache.set(k, { atMs: now, p });
  return p;
}

// Open-Meteo Marine (WaveWatch III) — significant wave height + period for a point.
async function fetchModelMarine(lat: number, lng: number, hoursAhead = 0): Promise<MarineRec> {
  const hour = Math.round(clamp(hoursAhead, 0, 96) / 3) * 3;
  const k = `m,${lat.toFixed(2)},${lng.toFixed(2)},${hour}`;
  const now = Date.now();
  const hit = marineCache.get(k);
  if (hit && now - hit.atMs < 20 * 60 * 1000) return hit.p;
  const none: MarineRec = {
    observedAtMs: null,
    forecastHour: hour,
    waves: { value: null, periodS: null, dir: null, observedAtMs: null },
    source: "open-meteo-marine",
  };
  const p = (async () => {
    const url = `${OPEN_METEO_MARINE}?latitude=${lat}&longitude=${lng}`
      + "&hourly=wave_height,wave_period,wave_direction"
      + "&timezone=UTC&forecast_days=6";
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(9000), headers: ERDDAP_HEADERS });
      if (!r.ok) throw new Error(`open-meteo-marine ${r.status}`);
      const d = await r.json();
      const times: string[] = d?.hourly?.time ?? [];
      const targetMs = Date.now() + hour * 3600000;
      const idx = times.length ? nearestHourlyIndex(times, targetMs) : -1;
      const observedAtMs = idx >= 0 ? Date.parse(times[idx] + "Z") : null;
      const htM = idx >= 0 ? num(d?.hourly?.wave_height?.[idx]) : null;
      const per = idx >= 0 ? num(d?.hourly?.wave_period?.[idx]) : null;
      const dir = idx >= 0 ? num(d?.hourly?.wave_direction?.[idx]) : null;
      return {
        observedAtMs,
        forecastHour: hour,
        waves: htM != null
          ? {
            value: Math.round(htM * 3.28084 * 10) / 10,
            periodS: per != null ? Math.round(per) : null,
            dir: dir != null ? Math.round(dir) : null,
            observedAtMs,
          }
          : { value: null, periodS: null, dir: null, observedAtMs: null },
        source: "open-meteo-marine",
      };
    } catch {
      return none;
    }
  })();
  marineCache.set(k, { atMs: now, p });
  return p;
}

// ── Gridded wind field for a bounding box (Open-Meteo bulk, ONE request) ──────
// Returns a FIXED-resolution grid { stepDeg, rows:[[lat,lng,speedKt,dirDeg],…] }
// snapped to absolute multiples of stepDeg, so the field is identical regardless
// of how the box was framed (stable across pan/zoom on the client). Resolution
// auto-coarsens to keep the point count bounded for large (zoomed-out) boxes.
const windGridCache = new Map<string, { atMs: number; p: Promise<{ stepDeg: number; rows: number[][] }> }>();
async function fetchWindGrid(latMin: number, latMax: number, lngMin: number, lngMax: number, hoursAhead = 0) {
  const hour = Math.round(clamp(hoursAhead, 0, 96) / 3) * 3;
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const CAP = 240; // Open-Meteo bulk + URL length budget
  const STEPS = [0.1, 0.15, 0.2, 0.25, 0.35, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0];
  const count = (s: number) => (Math.floor((a1 - a0) / s) + 1) * (Math.floor((o1 - o0) / s) + 1);
  let step = STEPS[STEPS.length - 1];
  for (const s of STEPS) { if (count(s) <= CAP) { step = s; break; } }
  const i0 = Math.floor(a0 / step), i1 = Math.ceil(a1 / step);
  const j0 = Math.floor(o0 / step), j1 = Math.ceil(o1 / step);
  const key = `${i0},${i1},${j0},${j1},${step},${hour}`;
  const now = Date.now();
  const hit = windGridCache.get(key);
  if (hit && now - hit.atMs < 20 * 60 * 1000) return hit.p;
  const lats: number[] = [], lngs: number[] = [];
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
    lats.push(Math.round(i * step * 1000) / 1000);
    lngs.push(Math.round(j * step * 1000) / 1000);
  }
  const p = (async () => {
    // gfs_seamless: HRRR 3-km where available (CONUS, 0–48h), GFS elsewhere.
    // NOT gfs_hrrr — that is HRRR-only and returns null offshore / beyond 48h,
    // which blanked the whole wind layer ("real wind unavailable").
    const url = `${OPEN_METEO_FORECAST}?latitude=${lats.join(",")}&longitude=${lngs.join(",")}`
      + "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn&timezone=UTC&forecast_days=5"
      + "&models=gfs_seamless";
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: ERDDAP_HEADERS });
      if (!r.ok) return { stepDeg: step, rows: [] as number[][] };
      const d = await r.json();
      const arr = Array.isArray(d) ? d : [d];
      const targetMs = Date.now() + hour * 3600000;
      const rows: number[][] = [];
      for (let n = 0; n < arr.length && n < lats.length; n++) {
        const e = arr[n];
        const times: string[] = e?.hourly?.time ?? [];
        if (!times.length) continue;
        const idx = nearestHourlyIndex(times, targetMs);
        const spd = num(e?.hourly?.wind_speed_10m?.[idx]);
        const dir = num(e?.hourly?.wind_direction_10m?.[idx]);
        const gust = num(e?.hourly?.wind_gusts_10m?.[idx]);
        if (spd != null && dir != null) {
          // null (not NaN) for a missing gust — NaN doesn't survive JSON.
          rows.push([lats[n], lngs[n], Math.round(spd * 10) / 10, Math.round(dir), gust != null ? Math.round(gust * 10) / 10 : null as unknown as number]);
        }
      }
      return { stepDeg: step, rows };
    } catch {
      return { stepDeg: step, rows: [] as number[][] };
    }
  })();
  windGridCache.set(key, { atMs: now, p });
  return p;
}

// ── NOAA SSH altimetry grid (nesdisSSH1day — RADS NRT, ~1-3 day latency) ─────
// Sea-level anomaly (sla, metres) + absolute geostrophic velocities
// (ugos/vgos, m/s) at 0.25° global resolution. Positive SLA = elevated sea
// surface = anticyclonic (warm-core eddy, Gulf Stream meander). Negative =
// depressed = cyclonic (cold-core eddy). This is the layer Hilton's and ROFFS
// charge $45-75/mo for — NOAA provides it free via CoastWatch ERDDAP.
type AltimetryGrid = {
  stepDeg: number;
  observedAtMs: number | null;
  rows: number[][];  // [lat, lng, sla_m, ugos_ms, vgos_ms]
  source?: string;
  forecastHour?: number;
  _forecast?: boolean;
};
const altimetryGridCache = new Map<string, { atMs: number; p: Promise<AltimetryGrid> }>();
let altiLatestTimeCache: { atMs: number; iso: string } | null = null;
// CoastWatch ERDDAP ignores relative (last-N) on this dataset — resolve the
// freshest pass once, then step back with explicit ISO timestamps.
async function getAltiLatestTimeIso(
  fetchErddap: (url: string) => Promise<Response | null>,
): Promise<string | null> {
  const now = Date.now();
  if (altiLatestTimeCache && now - altiLatestTimeCache.atMs < 60 * 60 * 1000) {
    return altiLatestTimeCache.iso;
  }
  const r = await fetchErddap(
    `${ALTIMETRY_ERDDAP}/${ALTIMETRY_SSH_DATASET}.csv?sla[(last)][(35.0000)][(-75.0000)]`,
  );
  if (!r || !r.ok) return null;
  const lines = (await r.text()).trim().split("\n");
  if (lines.length < 3) return null;
  const iso = lines[2].split(",")[0]?.trim();
  if (!iso) return null;
  altiLatestTimeCache = { atMs: now, iso };
  return iso;
}
function altiTimeConstraint(daysBack: number, latestIso: string | null): string {
  if (daysBack <= 0) return "[(last)]";
  if (!latestIso) return `[(last-${daysBack})]`; // fallback if probe fails
  const d = new Date(latestIso);
  if (!isFinite(d.getTime())) return `[(last-${daysBack})]`;
  d.setUTCDate(d.getUTCDate() - daysBack);
  return `[(${d.toISOString().replace(/\.\d{3}Z$/, "Z")})]`;
}
async function fetchAltimetryGrid(
  latMin: number, latMax: number, lngMin: number, lngMax: number,
  daysBack = 0,
): Promise<AltimetryGrid> {
  const s = ALTIMETRY_STEP;
  const back = Math.max(0, Math.min(6, Math.round(daysBack)));
  const a0 = Math.floor(Math.min(latMin, latMax) / s) * s;
  const a1 = Math.ceil(Math.max(latMin, latMax) / s) * s;
  const o0 = Math.floor(Math.min(lngMin, lngMax) / s) * s;
  const o1 = Math.ceil(Math.max(lngMin, lngMax) / s) * s;
  const key = `${a0.toFixed(3)},${a1.toFixed(3)},${o0.toFixed(3)},${o1.toFixed(3)},${back}`;
  const now = Date.now();
  const hit = altimetryGridCache.get(key);
  if (hit && now - hit.atMs < 6 * 60 * 60 * 1000) return hit.p; // 6h cache (daily product)
  const none: AltimetryGrid = { stepDeg: s, observedAtMs: null, rows: [] };
  // ERDDAP griddap can 502 or read-timeout intermittently on the upstream store,
  // especially for larger areas. Retry the pair once before giving up.
  const fetchErddap = async (url: string): Promise<Response | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetchNoaa(url, 25000);
        if (!r) continue;
        if (r.ok) return r;
        // 5xx from the ERDDAP proxy is worth a retry; 4xx is not.
        if (r.status < 500) return r;
      } catch { /* network/timeout — retry */ }
    }
    return null;
  };
  const p = (async (): Promise<AltimetryGrid> => {
    try {
      const enc = (v: number) => `(${v.toFixed(4)})`;
      const latestIso = back > 0 ? await getAltiLatestTimeIso(fetchErddap) : null;
      const timeSel = altiTimeConstraint(back, latestIso);
      const dims = `${timeSel}[${enc(a0)}:${enc(a1)}][${enc(o0)}:${enc(o1)}]`;
      // SLA and geostrophic u/v live in two sibling datasets on the same grid;
      // fetch both in parallel and join on the lat/lng cell.
      const [slaR, curR] = await Promise.all([
        fetchErddap(`${ALTIMETRY_ERDDAP}/${ALTIMETRY_SSH_DATASET}.csv?sla${dims}`),
        fetchErddap(`${ALTIMETRY_ERDDAP}/${ALTIMETRY_CUR_DATASET}.csv?u_current${dims},v_current${dims}`),
      ]);
      if (!slaR || !slaR.ok) return none;
      const parseCsv = (txt: string) => {
        const lines = txt.trim().split("\n");
        const out: { t: string; lat: number; lng: number; vals: number[] }[] = [];
        for (let i = 2; i < lines.length; i++) {
          const p = lines[i].split(",");
          if (p.length < 4) continue;
          const lat = parseFloat(p[1]), lng = parseFloat(p[2]);
          if (!isFinite(lat) || !isFinite(lng)) continue;
          out.push({ t: p[0].trim(), lat, lng, vals: p.slice(3).map(parseFloat) });
        }
        return out;
      };
      const slaRows = parseCsv(await slaR.text());
      if (!slaRows.length) return none;
      const curMap = new Map<string, number[]>();
      if (curR && curR.ok) {
        for (const r of parseCsv(await curR.text())) {
          curMap.set(`${r.lat.toFixed(3)},${r.lng.toFixed(3)}`, r.vals);
        }
      }
      let observedAtMs: number | null = null;
      const rows: number[][] = [];
      for (const r of slaRows) {
        const sla = r.vals[0];
        if (!isFinite(sla)) continue;
        if (!observedAtMs && r.t) { const ms = Date.parse(r.t); if (isFinite(ms)) observedAtMs = ms; }
        const cur = curMap.get(`${r.lat.toFixed(3)},${r.lng.toFixed(3)}`);
        const ug = cur && isFinite(cur[0]) ? cur[0] : 0;
        const vg = cur && isFinite(cur[1]) ? cur[1] : 0;
        rows.push([
          Math.round(r.lat * 1000) / 1000,
          Math.round(r.lng * 1000) / 1000,
          Math.round(sla * 10000) / 10000,
          Math.round(ug * 10000) / 10000,
          Math.round(vg * 10000) / 10000,
        ]);
      }
      return { stepDeg: s, observedAtMs, rows };
    } catch {
      return none;
    }
  })();
  // Only cache a successful, non-empty grid. Caching an empty/failed result
  // would poison this box for the full 6h TTL after a single ERDDAP hiccup.
  p.then((grid) => {
    if (grid.rows.length > 0) altimetryGridCache.set(key, { atMs: now, p });
    else altimetryGridCache.delete(key);
  }).catch(() => altimetryGridCache.delete(key));
  altimetryGridCache.set(key, { atMs: now, p });
  return p;
}

// ── RTOFS surface currents (ESPC-D-V02 via HYCOM NCSS, NetCDF-3 subset) ───────
// Returns only real model values; land / fill → NaN in grids, null in point samples.
type CurrentGrid = {
  step: number; stepLat: number; stepLng: number;
  minLat: number; minLng: number; nLat: number; nLng: number;
  u: number[]; v: number[]; observedAtMs: number;
};
type CurrentPoint = { driftKts: number; setDeg: number; u: number; v: number; observedAtMs: number };

function lon360To180(lon: number) {
  return lon > 180 ? lon - 360 : lon;
}
function isCurrentVal(v: number | null) {
  return v != null && isFinite(v) && Math.abs(v) < RTOFS_FILL * 0.1;
}
function currentFromUv(u: number, v: number): Omit<CurrentPoint, "observedAtMs"> {
  const driftKts = Math.round(Math.sqrt(u * u + v * v) * MS_TO_KT * 100) / 100;
  const setDeg = Math.round((Math.atan2(u, v) * 180 / Math.PI + 360) % 360);
  return { driftKts, setDeg, u: Math.round(u * 1000) / 1000, v: Math.round(v * 1000) / 1000 };
}

const rtofsTimeCache = new Map<string, { atMs: number; p: Promise<{ epochMs: number; hours: number[] } | null> }>();
async function getRtofsTimeAxis(): Promise<{ epochMs: number; hours: number[] } | null> {
  const key = "axis";
  const now = Date.now();
  const hit = rtofsTimeCache.get(key);
  if (hit && now - hit.atMs < 3 * 3600 * 1000) return hit.p;
  const p = (async () => {
    try {
      const [dasR, timeR] = await Promise.all([
        fetch(`${RTOFS_DODS}.das`, { signal: AbortSignal.timeout(8000), headers: ERDDAP_HEADERS }),
        fetch(`${RTOFS_DODS}.ascii?time`, { signal: AbortSignal.timeout(8000), headers: ERDDAP_HEADERS }),
      ]);
      if (!dasR.ok || !timeR.ok) return null;
      const das = await dasR.text();
      const units = das.match(/time\s*\{[^}]*units\s+"hours since ([^"]+)"/s)?.[1];
      if (!units) return null;
      const epochMs = Date.parse(units.replace(" UTC", "Z").replace(".000", ""));
      if (!isFinite(epochMs)) return null;
      const body = await timeR.text();
      const m = body.match(/time\[\d+\]\s*\n([\s\S]+)/);
      if (!m) return null;
      const hours = m[1].split(",").map((x) => parseFloat(x.trim())).filter((h) => isFinite(h));
      if (!hours.length) return null;
      return { epochMs, hours };
    } catch {
      return null;
    }
  })();
  rtofsTimeCache.set(key, { atMs: now, p });
  return p;
}

async function resolveRtofsValidTimeIso(hoursAhead = 0): Promise<{ iso: string; observedAtMs: number } | null> {
  const axis = await getRtofsTimeAxis();
  if (!axis) return null;
  const targetMs = Date.now() + Math.max(0, hoursAhead) * 3600000;
  let best = axis.hours[0], bestMs = axis.epochMs + best * 3600000;
  for (const h of axis.hours) {
    const ms = axis.epochMs + h * 3600000;
    if (Math.abs(ms - targetMs) < Math.abs(bestMs - targetMs)) {
      best = h; bestMs = ms;
    }
  }
  const iso = new Date(bestMs).toISOString().replace(".000Z", "Z");
  return { iso, observedAtMs: bestMs };
}

function parseRtofsNcssSync(buf: ArrayBuffer): {
  lats: number[]; lons: number[]; u: number[]; v: number[]; timeH: number;
} | null {
  try {
    const reader = new NetCDFReader(new Uint8Array(buf));
    const lats = reader.getDataVariable("lat") as number[];
    const lons = reader.getDataVariable("lon") as number[];
    const uRaw = reader.getDataVariable("water_u") as number[];
    const vRaw = reader.getDataVariable("water_v") as number[];
    const timeH = (reader.getDataVariable("time") as number[])[0];
    if (!lats?.length || !lons?.length || !uRaw?.length || !vRaw?.length || !isFinite(timeH)) return null;
    // RTOFS uv3z is [time, depth, lat, lon] with ~40 depth levels. We only want the
    // SURFACE current (depth[0]). The request pins vertCoord=0, but defensively take
    // just the first lat*lon block so a stray depth axis can never scramble the grid
    // (or bloat the payload ~40×). Surface is the first block because depth is the
    // outer axis after time.
    const surf = lats.length * lons.length;
    const u: number[] = [], v: number[] = [];
    for (let i = 0; i < surf; i++) {
      const ui = num(uRaw[i]), vi = num(vRaw[i]);
      u.push(isCurrentVal(ui) ? ui! : NaN);
      v.push(isCurrentVal(vi) ? vi! : NaN);
    }
    return { lats, lons, u, v, timeH };
  } catch {
    return null;
  }
}

async function parseRtofsNcssAsync(buf: ArrayBuffer) {
  const parsed = parseRtofsNcssSync(buf);
  if (!parsed) return null;
  const axis = await getRtofsTimeAxis();
  const observedAtMs = axis ? axis.epochMs + parsed.timeH * 3600000 : Date.now();
  return { lats: parsed.lats, lons: parsed.lons, u: parsed.u, v: parsed.v, observedAtMs };
}

function packCurrentGrid(
  lats: number[], lons: number[], u: number[], v: number[], observedAtMs: number,
): CurrentGrid | null {
  if (!lats.length || !lons.length) return null;
  const minLat = lats[0], maxLat = lats[lats.length - 1];
  const minLng = lon360To180(lons[0]);
  const nLat = lats.length, nLng = lons.length;
  // ESPC-D's grid is anisotropic (lat spacing ~0.04°, lon ~0.08° at CONUS
  // latitudes), so lat and lng steps MUST be tracked separately. Collapsing
  // them into one step displaced every sample ~2× in latitude — currents were
  // drawn at the wrong places and the whole field appeared to shift on pan.
  const stepLat = nLat > 1 ? Math.round((maxLat - minLat) / (nLat - 1) * 100000) / 100000 : RTOFS_NATIVE_STEP;
  const stepLng = nLng > 1
    ? Math.round(Math.abs(lon360To180(lons[nLng - 1]) - minLng) / (nLng - 1) * 100000) / 100000
    : RTOFS_NATIVE_STEP;
  const step = Math.max(stepLat, stepLng); // legacy field for older cached clients
  return { step, stepLat, stepLng, minLat, minLng, nLat, nLng, u, v, observedAtMs };
}

const currentGridCache = new Map<string, { atMs: number; p: Promise<CurrentGrid | null> }>();
async function fetchCurrentGrid(latMin: number, latMax: number, lngMin: number, lngMax: number, hoursAhead = 0) {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const CAP = 2500; // keep JSON under ~150KB
  const STEPS = [0.0833, 0.1, 0.15, 0.2, 0.25, 0.35, 0.5, 0.75, 1.0, 1.5, 2.0];
  const count = (s: number) => (Math.floor((a1 - a0) / s) + 1) * (Math.floor((o1 - o0) / s) + 1);
  let step = STEPS[STEPS.length - 1];
  for (const s of STEPS) { if (count(s) <= CAP) { step = s; break; } }
  const horizStride = Math.max(1, Math.round(step / RTOFS_NATIVE_STEP));
  const key = `${a0.toFixed(2)},${a1.toFixed(2)},${o0.toFixed(2)},${o1.toFixed(2)},${horizStride},${hoursAhead}`;
  const now = Date.now();
  const hit = currentGridCache.get(key);
  if (hit && now - hit.atMs < 2 * 3600 * 1000) return hit.p;

  const p = (async () => {
    const valid = await resolveRtofsValidTimeIso(hoursAhead);
    if (!valid) return null;
    const url = `${RTOFS_NCSS}?var=water_u&var=water_v&north=${a1}&south=${a0}&west=${o0}&east=${o1}`
      + `&horizStride=${horizStride}&vertCoord=0&time=${encodeURIComponent(valid.iso)}&accept=netcdf`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(25000), headers: ERDDAP_HEADERS });
      if (!r.ok) return null;
      const parsed = await parseRtofsNcssAsync(await r.arrayBuffer());
      if (!parsed) return null;
      return packCurrentGrid(parsed.lats, parsed.lons, parsed.u, parsed.v, parsed.observedAtMs);
    } catch {
      return null;
    }
  })();
  currentGridCache.set(key, { atMs: now, p });
  return p;
}

function sampleCurrentFromGrid(grid: CurrentGrid | null, lat: number, lng: number): CurrentPoint | null {
  if (!grid || !grid.nLat || !grid.nLng) return null;
  const sLat = grid.stepLat ?? grid.step, sLng = grid.stepLng ?? grid.step;
  const fi = (lat - grid.minLat) / sLat;
  const fj = (lng - grid.minLng) / sLng;
  if (fi < -0.001 || fj < -0.001 || fi > grid.nLat - 1 + 0.001 || fj > grid.nLng - 1 + 0.001) return null;
  const i0 = Math.max(0, Math.min(grid.nLat - 2, Math.floor(fi)));
  const j0 = Math.max(0, Math.min(grid.nLng - 2, Math.floor(fj)));
  const di = Math.max(0, Math.min(1, fi - i0)), dj = Math.max(0, Math.min(1, fj - j0));
  const idx = (i: number, j: number) => i * grid.nLng + j;
  const u00 = grid.u[idx(i0, j0)], u10 = grid.u[idx(i0 + 1, j0)], u01 = grid.u[idx(i0, j0 + 1)], u11 = grid.u[idx(i0 + 1, j0 + 1)];
  const v00 = grid.v[idx(i0, j0)], v10 = grid.v[idx(i0 + 1, j0)], v01 = grid.v[idx(i0, j0 + 1)], v11 = grid.v[idx(i0 + 1, j0 + 1)];
  const w = (a: number, b: number, c: number, d: number) => {
    if (!isFinite(a) || !isFinite(b) || !isFinite(c) || !isFinite(d)) return null;
    return (1 - di) * (1 - dj) * a + di * (1 - dj) * b + (1 - di) * dj * c + di * dj * d;
  };
  const u = w(u00, u10, u01, u11), v = w(v00, v10, v01, v11);
  if (u == null || v == null) return null;
  return { ...currentFromUv(u, v), observedAtMs: grid.observedAtMs };
}

async function fetchCurrentPoint(lat: number, lng: number, hoursAhead = 0): Promise<CurrentPoint | null> {
  const pad = 0.25;
  const grid = await fetchCurrentGrid(lat - pad, lat + pad, lng - pad, lng + pad, hoursAhead);
  return sampleCurrentFromGrid(grid, lat, lng);
}

// Bite-map ocean forecast is capped at +24 h (12 h steps) — longer horizons hurt
// credibility and mesoscale skill drops quickly.
function normalizeOceanForecastHour(hoursAhead = 0): number {
  const h = Math.max(0, Math.min(24, Math.round(hoursAhead)));
  if (h <= 6) return 0;
  if (h <= 18) return 12;
  return 24;
}

function rtofsBBoxStep(latMin: number, latMax: number, lngMin: number, lngMax: number, cap = 2500) {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const STEPS = [0.0833, 0.1, 0.15, 0.2, 0.25, 0.35, 0.5, 0.75, 1.0, 1.5, 2.0];
  const count = (s: number) => (Math.floor((a1 - a0) / s) + 1) * (Math.floor((o1 - o0) / s) + 1);
  let step = STEPS[STEPS.length - 1];
  for (const s of STEPS) { if (count(s) <= cap) { step = s; break; } }
  const horizStride = Math.max(1, Math.round(step / RTOFS_NATIVE_STEP));
  return { a0, a1, o0, o1, step, horizStride };
}

function parseRtofsScalarSync(buf: ArrayBuffer, varName: string): {
  lats: number[]; lons: number[]; vals: number[]; timeH: number;
} | null {
  try {
    const reader = new NetCDFReader(new Uint8Array(buf));
    const lats = reader.getDataVariable("lat") as number[];
    const lons = reader.getDataVariable("lon") as number[];
    const raw = reader.getDataVariable(varName) as number[];
    const timeH = (reader.getDataVariable("time") as number[])[0];
    if (!lats?.length || !lons?.length || !raw?.length || !isFinite(timeH)) return null;
    const surf = lats.length * lons.length;
    const vals: number[] = [];
    for (let i = 0; i < surf; i++) {
      const v = num(raw[i]);
      vals.push(isCurrentVal(v) ? v! : NaN);
    }
    return { lats, lons, vals, timeH };
  } catch {
    return null;
  }
}

async function parseRtofsScalarAsync(buf: ArrayBuffer, varName: string) {
  const parsed = parseRtofsScalarSync(buf, varName);
  if (!parsed) return null;
  const axis = await getRtofsTimeAxis();
  const observedAtMs = axis ? axis.epochMs + parsed.timeH * 3600000 : Date.now();
  return { ...parsed, observedAtMs };
}

type RtofsSstGrid = {
  stepDeg: number;
  rows: number[][];
  observedAtMs: number;
  forecastHour: number;
  source: string;
  _forecast: true;
};

const rtofsSstGridCache = new Map<string, { atMs: number; p: Promise<RtofsSstGrid | null> }>();
async function fetchRtofsSstGrid(
  latMin: number, latMax: number, lngMin: number, lngMax: number, hoursAhead = 12,
): Promise<RtofsSstGrid | null> {
  const fh = normalizeOceanForecastHour(hoursAhead);
  if (fh <= 0) return null;
  const { a0, a1, o0, o1, step, horizStride } = rtofsBBoxStep(latMin, latMax, lngMin, lngMax);
  const key = `sst,${a0.toFixed(2)},${a1.toFixed(2)},${o0.toFixed(2)},${o1.toFixed(2)},${horizStride},${fh}`;
  const now = Date.now();
  const hit = rtofsSstGridCache.get(key);
  if (hit && now - hit.atMs < 2 * 3600 * 1000) return hit.p;

  const p = (async (): Promise<RtofsSstGrid | null> => {
    const valid = await resolveRtofsValidTimeIso(fh);
    if (!valid) return null;
    const url = `${RTOFS_SST_NCSS}?var=water_temp&north=${a1}&south=${a0}&west=${o0}&east=${o1}`
      + `&horizStride=${horizStride}&vertCoord=0&time=${encodeURIComponent(valid.iso)}&accept=netcdf`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(25000), headers: ERDDAP_HEADERS });
      if (!r.ok) return null;
      const parsed = await parseRtofsScalarAsync(await r.arrayBuffer(), "water_temp");
      if (!parsed) return null;
      const rows: number[][] = [];
      for (let i = 0; i < parsed.lats.length; i++) {
        for (let j = 0; j < parsed.lons.length; j++) {
          const idx = i * parsed.lons.length + j;
          const c = parsed.vals[idx];
          if (!isFinite(c)) continue;
          const f = Math.round((c * 9 / 5 + 32) * 10) / 10;
          rows.push([
            Math.round(parsed.lats[i] * 1000) / 1000,
            Math.round(lon360To180(parsed.lons[j]) * 1000) / 1000,
            f,
            valid.observedAtMs,
          ]);
        }
      }
      if (!rows.length) return null;
      return {
        stepDeg: step,
        rows,
        observedAtMs: valid.observedAtMs,
        forecastHour: fh,
        source: "RTOFS ESPC-D-V02",
        _forecast: true,
      };
    } catch {
      return null;
    }
  })();
  rtofsSstGridCache.set(key, { atMs: now, p });
  return p;
}

const rtofsAltiGridCache = new Map<string, { atMs: number; p: Promise<AltimetryGrid> }>();
async function fetchRtofsModelAltimetryGrid(
  latMin: number, latMax: number, lngMin: number, lngMax: number, hoursAhead = 12,
): Promise<AltimetryGrid> {
  const fh = normalizeOceanForecastHour(hoursAhead);
  const none: AltimetryGrid = { stepDeg: ALTIMETRY_STEP, observedAtMs: null, rows: [] };
  if (fh <= 0) return none;
  const { a0, a1, o0, o1, horizStride } = rtofsBBoxStep(latMin, latMax, lngMin, lngMax);
  const key = `alti,${a0.toFixed(2)},${a1.toFixed(2)},${o0.toFixed(2)},${o1.toFixed(2)},${horizStride},${fh}`;
  const now = Date.now();
  const hit = rtofsAltiGridCache.get(key);
  if (hit && now - hit.atMs < 2 * 3600 * 1000) return hit.p;

  const p = (async (): Promise<AltimetryGrid> => {
    const valid = await resolveRtofsValidTimeIso(fh);
    if (!valid) return none;
    const sshUrl = `${RTOFS_SSH_NCSS}?var=surf_el&north=${a1}&south=${a0}&west=${o0}&east=${o1}`
      + `&horizStride=${horizStride}&time=${encodeURIComponent(valid.iso)}&accept=netcdf`;
    const curUrl = `${RTOFS_NCSS}?var=water_u&var=water_v&north=${a1}&south=${a0}&west=${o0}&east=${o1}`
      + `&horizStride=${horizStride}&vertCoord=0&time=${encodeURIComponent(valid.iso)}&accept=netcdf`;
    try {
      const [sshR, curR] = await Promise.all([
        fetch(sshUrl, { signal: AbortSignal.timeout(25000), headers: ERDDAP_HEADERS }),
        fetch(curUrl, { signal: AbortSignal.timeout(25000), headers: ERDDAP_HEADERS }),
      ]);
      if (!sshR.ok) return none;
      const ssh = await parseRtofsScalarAsync(await sshR.arrayBuffer(), "surf_el");
      if (!ssh) return none;
      let u: number[] = [], v: number[] = [];
      if (curR.ok) {
        const cur = await parseRtofsNcssAsync(await curR.arrayBuffer());
        if (cur) { u = cur.u; v = cur.v; }
      }
      const finite = ssh.vals.filter((x) => isFinite(x));
      const mean = finite.length ? finite.reduce((a, b) => a + b, 0) / finite.length : 0;
      const rows: number[][] = [];
      for (let i = 0; i < ssh.lats.length; i++) {
        for (let j = 0; j < ssh.lons.length; j++) {
          const idx = i * ssh.lons.length + j;
          const el = ssh.vals[idx];
          if (!isFinite(el)) continue;
          const sla = Math.round((el - mean) * 1000) / 1000;
          const ug = u[idx], vg = v[idx];
          rows.push([
            Math.round(ssh.lats[i] * 1000) / 1000,
            Math.round(lon360To180(ssh.lons[j]) * 1000) / 1000,
            sla,
            isFinite(ug) ? Math.round(ug * 1000) / 1000 : 0,
            isFinite(vg) ? Math.round(vg * 1000) / 1000 : 0,
          ]);
        }
      }
      return {
        stepDeg: horizStride * RTOFS_NATIVE_STEP,
        observedAtMs: valid.observedAtMs,
        rows,
        source: "RTOFS ESPC-D-V02",
        forecastHour: fh,
        _forecast: true,
      } as AltimetryGrid & { source?: string; forecastHour?: number; _forecast?: boolean };
    } catch {
      return none;
    }
  })();
  rtofsAltiGridCache.set(key, { atMs: now, p });
  return p;
}

async function fetchBuoy(lat: number, lng: number) {
  // Pull the nearest few buoys in parallel, then take EACH field (wind, waves,
  // water temp, pressure) from the nearest buoy that actually reports it. A single
  // buoy often has a dead sensor (e.g. anemometer down → WDIR/WSPD "MM"), so the
  // old "first responding buoy" approach lost wind whenever the closest buoy's
  // anemometer was out. Merging per-field keeps every value REAL and maximizes
  // coverage without inventing anything.
  const sorted = [...BUOYS]
    .sort((a, b) => nmBetween(lat, lng, a.lat, a.lng) - nmBetween(lat, lng, b.lat, b.lng))
    .slice(0, 5);
  const recs = (await Promise.all(sorted.map(async (b) => {
    const rec = await getBuoyCached(b.id);
    return rec ? { rec, nm: nmBetween(lat, lng, b.lat, b.lng) } : null;
  })))
    .filter((x): x is { rec: BuoyRec; nm: number } => x != null)
    .sort((a, b) => a.nm - b.nm); // nearest first
  if (!recs.length) return null;
  const nullField = { value: null as number | null, observedAtMs: null as number | null };
  // Nearest station that actually reports the field. Distance and age are
  // applied later in pickPointWeather — a July reading 140 nm away must not win.
  const pick = <T extends { value: number | null }>(sel: (r: BuoyRec) => T | null | undefined) => {
    for (const { rec, nm } of recs) {
      const f = sel(rec);
      if (f && f.value != null) return { field: f, nm, id: rec.id };
    }
    return null;
  };
  const wind = pick((r) => (r.wind?.value != null && r.wind.dir != null ? r.wind : null));
  const waves = pick((r) => r.waves);
  const waterTemp = pick((r) => r.waterTemp);
  const airTemp = pick((r) => r.airTemp);
  const pressure = pick((r) => r.pressure);
  const barometer = pick((r) => r.barometer);
  return {
    buoyId: recs[0].rec.id, buoyNm: Math.round(recs[0].nm),
    observedAtMs: recs[0].rec.observedAtMs,
    wind: wind?.field ?? { value: null, dir: null, observedAtMs: null },
    windNm: wind?.nm ?? null,
    waves: waves?.field ?? nullField,
    waveNm: waves?.nm ?? null,
    waveId: waves?.id ?? null,
    waterTemp: waterTemp?.field ?? nullField,
    airTemp: airTemp?.field ?? nullField,
    pressure: pressure?.field ?? nullField,
    pressureNm: pressure?.nm ?? null,
    barometer: barometer?.field ?? nullField,
  };
}

function weatherAtPoint(
  buoy: Awaited<ReturnType<typeof fetchBuoy>>,
  model: ModelWindRec,
  marine: MarineRec,
  hoursAhead = 0,
) {
  const picked = pickPointWeather({
    nowMs: Date.now(),
    buoyWind: buoy?.wind ?? null,
    buoyWindNm: buoy?.windNm ?? null,
    buoyWaves: buoy?.waves ?? null,
    buoyWaveNm: buoy?.waveNm ?? null,
    buoyPressure: buoy?.pressure ?? null,
    buoyPressureNm: buoy?.pressureNm ?? null,
    buoyBarometer: buoy?.barometer ?? null,
    modelWind: model.wind,
    modelPressure: model.pressure,
    modelBarometer: model.barometer,
    marineWaves: marine.waves,
  });
  // Model stand-ins are valid at the selected forecast hour. Stamp that time so
  // a +12h/+24h score is not marked "too old" against a future clock, and a
  // stale buoy is not what the bite map keeps when GFS is the replacement.
  const validMs = Date.now() + Math.max(0, hoursAhead) * 3600000;
  const asModel = <T extends { observedAtMs: number | null }>(field: T, fromModel: boolean): T =>
    fromModel ? { ...field, observedAtMs: validMs, _forecast: true } : field;
  return {
    ...picked,
    wind: asModel(picked.wind, picked.windFrom === "model"),
    pressure: asModel(picked.pressure, picked.pressure === model.pressure),
    barometer: asModel(picked.barometer, picked.barometer === model.barometer),
    waves: asModel(picked.waves, picked.wavesFrom === "model"),
  };
}

// ── Distance- & freshness-weighted SST blend (grid base + buoy correction) ───
// GOVERNING PRINCIPLE (unchanged): real data or an honest absence — never
// synthetic. The high-res gridded SST (MUR) is the spatially-complete BASE; a
// nearby NDBC buoy CORRECTS it, with influence that falls off as the buoy gets
// farther (≈0 by 50 nm) or staler. Near dense buoys (New England / Gulf shelf)
// the buoy dominates; in sparse, high-gradient water (Mid-Atlantic Gulf Stream
// wall, Loop Current eddies) the high-res grid carries the cell — no hard region
// switch. If neither side has a value, the result is { null, null }.
const SST_BUOY_MAX_NM = Number(Deno.env.get("SST_BUOY_MAX_NM") ?? "60");
type SstSrc = { value: number | null; observedAtMs: number | null };
type BuoySst = { value: number; observedAtMs: number | null; distNm: number };
type BuoyTemp = { lat: number; lng: number; value: number; observedAtMs: number | null };

export function blendSst(grid: SstSrc | null, buoy: BuoySst | null): SstSrc {
  const now = Date.now();
  const ageH = (ms: number | null) => (ms != null ? Math.max(0, (now - ms) / 3600000) : null);
  const gridOk = !!(grid && grid.value != null);
  const buoyOk = !!(buoy && buoy.value != null && buoy.distNm <= SST_BUOY_MAX_NM);
  // (a) BOTH present → distance/freshness blend.
  if (gridOk && buoyOk) {
    const g = grid as SstSrc, b = buoy as BuoySst;
    let wDist = clamp(1 - b.distNm / 50, 0, 1); // 2nm→0.96, 20nm→0.60, 50nm→0
    wDist = wDist * wDist;                       // soften: 2nm→~0.92, 20nm→~0.36, 50nm→0
    const buoyFresh = clamp(1 - (ageH(b.observedAtMs) ?? 0) / 24, 0.1, 1); // buoy decays over 24h
    const gridFresh = clamp(1 - (ageH(g.observedAtMs) ?? 0) / 48, 0.1, 1); // grid decays over 48h
    let wBuoy = wDist * buoyFresh;
    wBuoy = wBuoy / (wBuoy + gridFresh);         // normalize against grid freshness
    const value = Math.round((wBuoy * b.value + (1 - wBuoy) * (g.value as number)) * 10) / 10;
    // Age reflects the blend: weight-average the contributing observation times.
    const observedAtMs = (b.observedAtMs != null && g.observedAtMs != null)
      ? Math.round(wBuoy * b.observedAtMs + (1 - wBuoy) * g.observedAtMs)
      : (b.observedAtMs ?? g.observedAtMs);
    return { value, observedAtMs };
  }
  // (b) GRID only.
  if (gridOk) return { value: (grid as SstSrc).value, observedAtMs: (grid as SstSrc).observedAtMs };
  // (c) BUOY only (already constrained to ≤ max radius).
  if (buoyOk) return { value: (buoy as BuoySst).value, observedAtMs: (buoy as BuoySst).observedAtMs };
  // (d) NEITHER.
  return { value: null, observedAtMs: null };
}

// Nearest WTMP-reporting buoy (within max radius) to a point, as an SST
// correction source. Operates over a prefetched/cached list so a grid blend over
// hundreds of cells fires NO extra NDBC requests.
export function nearestBuoySst(lat: number, lng: number, buoyList: BuoyTemp[]): BuoySst | null {
  let best: BuoySst | null = null;
  for (const b of buoyList) {
    const nm = nmBetween(lat, lng, b.lat, b.lng);
    if (nm <= SST_BUOY_MAX_NM && (!best || nm < best.distNm)) {
      best = { value: b.value, observedAtMs: b.observedAtMs, distNm: nm };
    }
  }
  return best;
}

// Prefetch every buoy's live water temp ONCE per request. Deduped by station via
// the 10-min buoy cache, so the 90-point grid build never refetches a buoy.
async function buoyWtmpList(): Promise<BuoyTemp[]> {
  const recs = await Promise.all(BUOYS.map(async (b) => {
    const rec = await getBuoyCached(b.id);
    return rec && rec.waterTemp.value != null
      ? { lat: b.lat, lng: b.lng, value: rec.waterTemp.value, observedAtMs: rec.waterTemp.observedAtMs }
      : null;
  }));
  return recs.filter((x): x is BuoyTemp => x != null);
}

// ── ERDDAP: latest gridded value at a point ──────────────────────────────────
// griddap lets you ask for the most recent time slice nearest a lat/lng. We use
// the "last" time index and the nearest grid cell, returning value + the time.
async function fetchGridPoint(
  base: string,
  dataset: string,
  varName: string,
  lat: number,
  lng: number,
  hasAltitude = false,
  lookbackSteps = 0,
) {
  // Query the nearest cell. .json returns {table:{columnNames,rows}}.
  // Time index:
  //   • lookbackSteps === 0 → just the latest slice:  <var>[(last)]...
  //   • lookbackSteps  >  0 → the last N+1 slices:     <var>[last-N:last]...
  // We then walk newest→oldest and return the most recent NON-NULL real
  // observation. This is the "best available real data" rule: satellite pixels
  // are frequently cloud-gapped (null) on any single day, so for slow-changing
  // variables (SST, chlorophyll) we fall back to the most recent cloud-free
  // observation at that pixel instead of dropping the variable. The returned
  // observedAt is the REAL time of that observation, so the freshness model can
  // age/label it correctly. Nothing is invented — only real measurements are used.
  //
  // Altitude: surface-layer datasets (e.g. VIIRS chlorophyll) carry an altitude
  // dimension that must be indexed or ERDDAP errors with "wrong number of dimensions".
  const altIdx = hasAltitude ? "%5B(0.0)%5D" : "";
  const timeIdx = lookbackSteps > 0 ? `%5Blast-${lookbackSteps}:last%5D` : "%5B(last)%5D";
  const url = `${base}/${dataset}.json?${varName}${timeIdx}${altIdx}%5B(${lat})%5D%5B(${lng})%5D`;
  try {
    // Some NOAA ERDDAP hosts (e.g. coastwatch.noaa.gov) reject requests that lack
    // a conventional User-Agent (the default Deno UA gets a 403), so set one.
    const r = await fetchNoaa(url, 28000);
    if (!r || !r.ok) return { value: null, observedAtMs: null };
    const d = await r.json();
    const cols: string[] = d?.table?.columnNames ?? [];
    const rows: unknown[][] = d?.table?.rows ?? [];
    const ti = cols.indexOf("time");
    const vi = cols.indexOf(varName);
    for (let i = rows.length - 1; i >= 0; i--) {
      const value = num(rows[i][vi]);
      if (value != null) {
        const observedAtMs = ti >= 0 && typeof rows[i][ti] === "string" ? Date.parse(rows[i][ti] as string) : null;
        return { value, observedAtMs };
      }
    }
    return { value: null, observedAtMs: null };
  } catch {
    return { value: null, observedAtMs: null };
  }
}

// ── NOAA CO-OPS tide (real harmonic predictions) ─────────────────────────────
// Tide "stage" = how hard the water is moving (0 = slack, 1 = peak flood/ebb),
// which is what drives the inshore/nearshore bite. We derive it from the rate of
// change of the official NOAA water-level PREDICTION curve at the nearest tide
// station: find the nearest station, pull a few hours of 6-minute predictions
// around now, and take |dWater/dt| normalised by the window's peak slope. These
// are real, published astronomical predictions — nothing synthetic.
const COOPS_MD = "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions";
const COOPS_PRED = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";
// Singleton promise so concurrent cold-start requests share ONE stations fetch.
let _stationsPromise: Promise<{ id: string; lat: number; lng: number }[]> | null = null;
function ensureTideStations() {
  if (!_stationsPromise) {
    _stationsPromise = (async () => {
      try {
        const r = await fetch(COOPS_MD, { signal: AbortSignal.timeout(9000), headers: ERDDAP_HEADERS });
        if (!r.ok) return [];
        const d = await r.json();
        return (d?.stations ?? [])
          // Only REFERENCE stations (type "R") return harmonic predictions via the
          // datagetter; subordinate stations ("S") return "No Predictions data".
          .filter((s: Record<string, unknown>) => String(s.type) === "R")
          .map((s: Record<string, unknown>) => ({ id: String(s.id), lat: Number(s.lat), lng: Number(s.lng) }))
          // Keep US East + Gulf coast to keep the nearest-search small.
          .filter((s: { id: string; lat: number; lng: number }) =>
            isFinite(s.lat) && isFinite(s.lng) && s.lat > 22 && s.lat < 47 && s.lng > -98 && s.lng < -64);
      } catch {
        return [];
      }
    })();
  }
  return _stationsPromise;
}
// Per-station prediction cache (15 min) keyed by station id + forecast hour.
const tideCache = new Map<string, { atMs: number; value: number | null; state: string | null; validAtMs: number | null }>();
const pad2 = (n: number) => String(n).padStart(2, "0");
const coopsDate = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
};

type TideRec = {
  value: number | null;
  state: string | null;
  station: string | null;
  observedAtMs: number | null;
  _forecast?: boolean;
  forecastHour?: number;
};

function tidePayload(t: TideRec) {
  return {
    value: t.value,
    state: t.state,
    observedAtMs: t.observedAtMs,
    ...(t._forecast ? { _forecast: true, forecastHour: t.forecastHour } : {}),
  };
}

async function fetchTide(lat: number, lng: number, hoursAhead = 0): Promise<TideRec> {
  const none: TideRec = { value: null, state: null, station: null, observedAtMs: null };
  const hour = Math.round(clamp(hoursAhead, 0, 96) / 3) * 3;
  const targetMs = Date.now() + hour * 3600000;
  const stations = await ensureTideStations();
  if (!stations.length) return none;
  let best: { id: string; lat: number; lng: number } | null = null;
  let bestNm = Infinity;
  for (const s of stations) {
    const d = nmBetween(lat, lng, s.lat, s.lng);
    if (d < bestNm) { bestNm = d; best = s; }
  }
  // No reference station within ~90 nm → no honest tide signal for this point.
  if (!best || bestNm > 90) return none;
  const now = Date.now();
  const cacheKey = `${best.id},${hour}`;
  const hit = tideCache.get(cacheKey);
  if (hit && now - hit.atMs < 15 * 60 * 1000) {
    return {
      value: hit.value,
      state: hit.state,
      station: best.id,
      observedAtMs: hit.validAtMs ?? targetMs,
      ...(hour > 0 ? { _forecast: true, forecastHour: hour } : {}),
    };
  }
  const url = `${COOPS_PRED}?product=predictions&application=bluewaterintel`
    + `&begin_date=${encodeURIComponent(coopsDate(targetMs - 3 * 3600 * 1000))}`
    + `&end_date=${encodeURIComponent(coopsDate(targetMs + 3 * 3600 * 1000))}`
    + `&datum=MLLW&station=${best.id}&time_zone=gmt&units=english&interval=6&format=json`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(9000), headers: ERDDAP_HEADERS });
    if (!r.ok) return none;
    const d = await r.json();
    const preds = (d?.predictions ?? [])
      .map((p: { t: string; v: string }) => ({ t: Date.parse(p.t.replace(" ", "T") + "Z"), v: Number(p.v) }))
      .filter((p: { t: number; v: number }) => isFinite(p.t) && isFinite(p.v));
    if (preds.length < 3) return none;
    let maxSlope = 0;
    const slopes: { tMid: number; s: number }[] = [];
    for (let i = 1; i < preds.length; i++) {
      const dtH = (preds[i].t - preds[i - 1].t) / 3600000;
      if (dtH <= 0) continue;
      const s = (preds[i].v - preds[i - 1].v) / dtH; // ft/hr
      slopes.push({ tMid: (preds[i].t + preds[i - 1].t) / 2, s });
      if (Math.abs(s) > maxSlope) maxSlope = Math.abs(s);
    }
    if (!slopes.length || maxSlope <= 0) return none;
    let cur = slopes[0], bd = Infinity;
    for (const sl of slopes) { const dd = Math.abs(sl.tMid - targetMs); if (dd < bd) { bd = dd; cur = sl; } }
    const value = Math.min(1, Math.abs(cur.s) / maxSlope);
    const state = cur.s > maxSlope * 0.1 ? "rising" : cur.s < -maxSlope * 0.1 ? "falling" : "slack";
    const validAtMs = Math.round(cur.tMid);
    tideCache.set(cacheKey, { atMs: now, value, state, validAtMs });
    return {
      value,
      state,
      station: best.id,
      observedAtMs: validAtMs,
      ...(hour > 0 ? { _forecast: true, forecastHour: hour } : {}),
    };
  } catch {
    return none;
  }
}

// Per-point lookback windows (module-level so batch + point modes share them).
const SST_LOOKBACK = Number(Deno.env.get("SST_LOOKBACK") ?? "3");
// Gap-filled VIIRS DINEOF chlor: prefer the newest ERDDAP slice (lookback 0),
// stepping back only if that slice is not posted yet. CHL_MAX_LOOKBACK caps retries.
const CHL_MAX_LOOKBACK = Number(Deno.env.get("CHL_MAX_LOOKBACK") ?? "2");

function chlorIsCurrent(observedAtMs: number | null) {
  return observedAtMs != null && Date.now() - observedAtMs <= CHL_PRIMARY_MAX_AGE_H * 3600000;
}

async function fetchChlorPoint(lat: number, lng: number) {
  let primary: { value: number | null; observedAtMs: number | null } = { value: null, observedAtMs: null };
  for (let lb = 0; lb <= CHL_MAX_LOOKBACK; lb++) {
    const hit = await fetchGridPoint(CHL_ERDDAP, CHL_DATASET, CHL_VAR, lat, lng, CHL_HAS_ALTITUDE, lb);
    if (hit.value != null) { primary = hit; break; }
  }
  if (chlorIsCurrent(primary.observedAtMs)) return primary;
  const hits = await Promise.all(CHL_FALLBACK_DATASETS.map((ds) =>
    fetchGridPoint(CHL_ERDDAP, ds, CHL_VAR, lat, lng, true, CHL_FALLBACK_LOOKBACK)));
  let best = primary;
  for (const h of hits) {
    if (h.value != null && (h.observedAtMs ?? 0) > (best.observedAtMs ?? 0)) best = h;
  }
  return best;
}

// Assemble one point's full ocean payload from the real sources. Used by both
// the single-point GET and the batched predictinputs mode so values are IDENTICAL
// regardless of how they're requested.
// Apply Open-Meteo forecast wind/pressure/air for a future hour. When hoursAhead
// is 0 the caller uses buoy observations instead — never mix current obs into a
// forecast request (that would misrepresent the selected time).
function forecastWeatherFields(model: ModelWindRec, marine: MarineRec | null, hoursAhead: number) {
  const fh = Math.round(clamp(hoursAhead, 0, 96) / 3) * 3;
  const validMs = Date.now() + fh * 3600000;
  const mark = <T extends { value: number | null; observedAtMs: number | null }>(f: T) =>
    ({ ...f, _forecast: true, forecastHour: fh, observedAtMs: validMs });
  return {
    forecastHour: fh,
    wind: (model.wind.value != null && model.wind.dir != null)
      ? mark(model.wind)
      : { value: null, dir: null, observedAtMs: null },
    airTemp: model.airTemp.value != null ? mark(model.airTemp) : { value: null, observedAtMs: null },
    pressure: model.pressure.value != null ? mark(model.pressure) : { value: null, observedAtMs: null },
    barometer: model.barometer.value != null ? mark(model.barometer) : { value: null, observedAtMs: null },
    waves: marine?.waves?.value != null
      ? { ...marine.waves, _forecast: true, forecastHour: fh }
      : { value: null, periodS: null, observedAtMs: null },
    waterTemp: { value: null, observedAtMs: null },
    sources: { wind: model.source, waves: marine?.source ?? "open-meteo-marine" },
  };
}

async function assembleOcean(lat: number, lng: number, hoursAhead = 0) {
  const useForecast = hoursAhead > 0;
  const [buoy, sst, chlorRaw, tide, buoyTemps, model, marine, current] = await Promise.all([
    useForecast ? Promise.resolve(null) : fetchBuoy(lat, lng),
    fetchGridPoint(SST_ERDDAP, SST_DATASET, SST_VAR, lat, lng, SST_HAS_ALTITUDE, SST_LOOKBACK),
    fetchChlorPoint(lat, lng),
    fetchTide(lat, lng, hoursAhead),
    buoyWtmpList(),
    fetchModelWind(lat, lng, hoursAhead),
    fetchModelMarine(lat, lng, hoursAhead),
    fetchCurrentPoint(lat, lng, hoursAhead),
  ]);
  // Gridded SST (MUR, °F) is the base; convert units (MUR analysed_sst is Kelvin).
  let gridSstF: SstSrc = { value: null, observedAtMs: sst.observedAtMs };
  if (sst.value != null) {
    let c = sst.value;
    if (c > 200) c = c - 273.15;
    gridSstF = { value: Math.round((c * 9 / 5 + 32) * 10) / 10, observedAtMs: sst.observedAtMs };
  }
  // Correct the grid with the nearest live buoy (distance/freshness weighted).
  const buoySst = nearestBuoySst(lat, lng, buoyTemps);
  const sstF = blendSst(gridSstF, buoySst);
  const wx = useForecast && model ? forecastWeatherFields(model, marine, hoursAhead) : null;
  const live = wx ? null : weatherAtPoint(buoy, model, marine, hoursAhead);
  const waves = wx ? wx.waves : live!.waves;
  return {
    point: { lat, lng },
    fetchedAtMs: Date.now(),
    ...(wx ? { forecastHour: wx.forecastHour } : {}),
    sst: sstF,
    chlor: { value: chlorRaw.value, observedAtMs: chlorRaw.observedAtMs },
    wind: wx ? wx.wind : live!.wind,
    waves,
    waterTemp: wx ? wx.waterTemp : (buoy?.waterTemp ?? { value: null, observedAtMs: null }),
    airTemp: wx ? wx.airTemp : (buoy?.airTemp?.value != null ? buoy.airTemp : model.airTemp),
    pressure: wx ? wx.pressure : live!.pressure,
    barometer: wx ? wx.barometer : live!.barometer,
    tide: tidePayload(tide),
    current,
    sources: {
      sst: SST_DATASET,
      sstBuoy: buoySst ? { nm: Math.round(buoySst.distNm), observedAtMs: buoySst.observedAtMs } : null,
      chlor: CHL_DATASET,
      buoy: buoy ? { id: buoy.buoyId, nm: buoy.buoyNm } : null,
      tide: tide.station,
      waves: wx ? (marine.source) : (live!.wavesFrom === "buoy" && buoy?.waveId ? `NDBC ${buoy.waveId}` : marine.source),
      current: current ? "RTOFS ESPC-D-V02" : null,
      ...(wx?.sources ?? {}),
    },
  };
}

// High-res gridded SST (GHRSST MUR L4, 1 km daily) for a box →
// { stepDeg, rows:[[lat,lng,°F,observedAtMs],…] }. We request the last few daily
// slices and keep, per cell, the FRESHEST real (non-fill) value with its real
// observation time — i.e. step back day-by-day until that cell has valid data,
// rather than trusting one fixed slice. MUR is the high-res source that resolves
// sharp fronts (Gulf Stream wall) that coarse products smear. Units: analysed_sst
// is Kelvin → converted to °F to match the app. Never synthesized.
//
// opts.targetDeg — grid spacing override (map overlay requests denser steps when
//   zoomed in). Clamped to [0.01, 0.10].
// Per-instance cache of assembled sstgrid overlay responses. MUR is a daily
// product, so a few hours of reuse costs nothing in freshness and saves a very
// expensive upstream call on every pan within a warm instance.
const SSTGRID_TTL_MS = 3 * 60 * 60 * 1000;
const sstGridCache = new Map<string, { body: unknown; atMs: number }>();

// GOES-19 hourly SST (AOML CoastWatch). Time axis is seconds since 1970, so
// "6 hours before the newest file" is (last-21600), not (last-6). The grid
// covers 60S–60N and 134W–16W: California through the Atlantic, not Hawaii.
// Each request is one hour of the viewport. Nothing is written to storage.
const GOES_SST_ERDDAP = Deno.env.get("GOES_SST_ERDDAP") ?? "https://cwcgom.aoml.noaa.gov/erddap/griddap";
const GOES_SST_DATASET = Deno.env.get("GOES_SST_DATASET") ?? "goes19SSThourly";
const GOES_SST_THREDDS = Deno.env.get("GOES_SST_THREDDS")
  ?? "https://cwcgom.aoml.noaa.gov/thredds/dodsC/GOES19SSTHOURLY/SST.nc";
const GOES_SST_NATIVE = 0.02;
const GOES_LAT_ORIGIN = -59.99;
const GOES_LNG_ORIGIN = -133.99;
const GOES_LAT_MIN = -59.99, GOES_LAT_MAX = 59.99;
const GOES_LNG_MIN = -133.99, GOES_LNG_MAX = -16.01;
const SST_PASS_MAX_HOURS = 48;
const SSTPASS_LATEST_TTL_MS = 20 * 60 * 1000;
const SSTPASS_OLDER_TTL_MS = 6 * 60 * 60 * 1000;
const sstPassCache = new Map<string, { body: unknown; atMs: number }>();

/** Map overlay MUR abort budget before Open-Meteo marine SST (PFEG often hangs). */
function sstOverlayMurTimeoutMs(): number {
  const raw = Number(Deno.env.get("SST_OVERLAY_MUR_TIMEOUT_MS") ?? "8000");
  return Math.max(3000, Math.min(45000, Number.isFinite(raw) ? raw : 8000));
}

// opts.lookback — daily slices to search for freshest non-fill per cell.
// opts.timeoutMs — abort budget for the ERDDAP call. The default is deliberately
//   tight because the scoring assembly runs this inside a ~50 s client budget.
//   The map overlay passes a longer one: measured against this host, successful
//   MUR pulls take 14–30 s and the latency is NOT proportional to payload (305
//   KiB took 30 s while 914 KiB took 14 s), so a 20 s abort was killing roughly
//   half of the pulls that would have succeeded. Latency here is upstream load,
//   not data volume, so waiting longer is the only thing that helps.
// opts.retries — extra attempts on timeout/5xx; the host stalls intermittently.
async function fetchSstRows(
  latMin: number,
  latMax: number,
  lngMin: number,
  lngMax: number,
  opts: { targetDeg?: number; lookback?: number; timeoutMs?: number; retries?: number; daysBack?: number } = {},
) {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const native = Number(Deno.env.get("SST_STEP_DEG") ?? "0.01");
  const envTarget = Number(Deno.env.get("SSTGRID_DEG") ?? "0.05");
  const targetDeg = Math.max(0.01, Math.min(0.10,
    (typeof opts.targetDeg === "number" && isFinite(opts.targetDeg)) ? opts.targetDeg : envTarget));
  const strideIdx = Math.max(1, Math.round(targetDeg / native));
  const envLookback = Math.max(0, Number(Deno.env.get("SSTGRID_LOOKBACK") ?? "4"));
  const lookback = Math.max(0, Math.min(6,
    (typeof opts.lookback === "number" && isFinite(opts.lookback)) ? opts.lookback : envLookback));
  const singleDayBack = (typeof opts.daysBack === "number" && isFinite(opts.daysBack))
    ? Math.max(0, Math.min(14, Math.round(opts.daysBack)))
    : null;
  const altIdx = SST_HAS_ALTITUDE ? "%5B(0.0)%5D" : "";
  const timeIdx = singleDayBack != null
    ? `%5Blast-${singleDayBack}%5D`
    : (lookback > 0 ? `%5Blast-${lookback}:last%5D` : "%5B(last)%5D");
  const url = `${SST_ERDDAP}/${SST_DATASET}.json`
    + `?${SST_VAR}${timeIdx}${altIdx}`
    + `%5B(${a0}):${strideIdx}:(${a1})%5D%5B(${o0}):${strideIdx}:(${o1})%5D`;
  const timeoutMs = Math.max(5000, Math.min(60000,
    (typeof opts.timeoutMs === "number" && isFinite(opts.timeoutMs)) ? opts.timeoutMs : 35000));
  const retries = Math.max(0, Math.min(2, opts.retries ?? 0));
  try {
    let r: Response | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: ERDDAP_HEADERS });
        if (res.ok) { r = res; break; }
        // 5xx from the ERDDAP proxy is worth another try; 4xx is not.
        if (res.status < 500) return { stepDeg: strideIdx * native, rows: [] as unknown[][] };
      } catch { /* timeout / network — this host stalls intermittently, retry */ }
    }
    if (!r) return { stepDeg: strideIdx * native, rows: [] as unknown[][] };
    const d = await r.json();
    const cols: string[] = d?.table?.columnNames ?? [];
    const rawRows: unknown[][] = d?.table?.rows ?? [];
    const ti = cols.indexOf("time"), li = cols.indexOf("latitude"), gi = cols.indexOf("longitude"), vi = cols.indexOf(SST_VAR);
    // Freshest non-fill value per cell across the lookback window (map overlay
    // default). Historical slider requests a single daily slice via daysBack.
    const best = new Map<string, { lat: number; lng: number; f: number; ms: number }>();
    for (const row of rawRows) {
      let c = num(row[vi]);
      if (c == null) continue;
      if (c > 200) c = c - 273.15;            // Kelvin → C
      const f = Math.round((c * 9 / 5 + 32) * 10) / 10;
      const la = num(row[li]), ln = num(row[gi]);
      if (la == null || ln == null) continue;
      const ms = ti >= 0 && typeof row[ti] === "string" ? Date.parse(row[ti] as string) : 0;
      const k = `${la.toFixed(3)},${ln.toFixed(3)}`;
      const cur = best.get(k);
      if (singleDayBack != null) {
        if (!cur) best.set(k, { lat: la, lng: ln, f, ms });
      } else if (!cur || ms > cur.ms) {
        best.set(k, { lat: la, lng: ln, f, ms });
      }
    }
    const rows = [...best.values()].map((c) =>
      [Math.round(c.lat * 1000) / 1000, Math.round(c.lng * 1000) / 1000, c.f, c.ms || null]);
    return { stepDeg: strideIdx * native, rows };
  } catch {
    return { stepDeg: strideIdx * native, rows: [] as unknown[][] };
  }
}

// Header banner + tide-station resolution — buoy, one SST grid point, and tide.
// Skips RTOFS current, chlorophyll, and the buoy-wtmp sweep so cold-start stays
// ~2–8 s instead of the 25 s+ full ocean assembly (which was timing out the
// client at 12 s and leaving the banner blank).
async function assembleConditions(lat: number, lng: number, hoursAhead = 0) {
  const useForecast = hoursAhead > 0;
  const [buoy, sst, tide, model, marine] = await Promise.all([
    useForecast ? Promise.resolve(null) : fetchBuoy(lat, lng),
    fetchGridPoint(SST_ERDDAP, SST_DATASET, SST_VAR, lat, lng, SST_HAS_ALTITUDE, SST_LOOKBACK),
    fetchTide(lat, lng, hoursAhead),
    fetchModelWind(lat, lng, hoursAhead),
    fetchModelMarine(lat, lng, hoursAhead),
  ]);
  let gridSstF: SstSrc = { value: null, observedAtMs: sst.observedAtMs };
  if (sst.value != null) {
    let c = sst.value;
    if (c > 200) c = c - 273.15;
    gridSstF = { value: Math.round((c * 9 / 5 + 32) * 10) / 10, observedAtMs: sst.observedAtMs };
  }
  const wx = useForecast && model ? forecastWeatherFields(model, marine, hoursAhead) : null;
  const live = wx ? null : weatherAtPoint(buoy, model, marine, hoursAhead);
  return {
    point: { lat, lng },
    fetchedAtMs: Date.now(),
    ...(wx ? { forecastHour: wx.forecastHour } : {}),
    sst: gridSstF,
    chlor: { value: null, observedAtMs: null },
    wind: wx ? wx.wind : live!.wind,
    waves: wx ? wx.waves : live!.waves,
    waterTemp: wx ? wx.waterTemp : (buoy?.waterTemp ?? { value: null, observedAtMs: null }),
    airTemp: wx ? wx.airTemp : (buoy?.airTemp?.value != null ? buoy.airTemp : model.airTemp),
    pressure: wx ? wx.pressure : live!.pressure,
    barometer: wx ? wx.barometer : live!.barometer,
    tide: tidePayload(tide),
    current: null,
    sources: {
      sst: gridSstF.value != null ? SST_DATASET : null,
      buoy: buoy ? { id: buoy.buoyId, nm: buoy.buoyNm } : null,
      tide: tide.station,
      waves: wx ? marine.source : (live!.wavesFrom === "buoy" && buoy?.waveId ? `NDBC ${buoy.waveId}` : marine.source),
      ...(wx?.sources ?? {}),
      ...(!wx && live!.windFrom === "model" ? { wind: model.source } : {}),
    },
  };
}

// Light field point: buoy (wind/waves/temps/pressure) + tide only. SST and
// chlorophyll come from their grids, so we skip the per-point ERDDAP calls here.
async function assembleFieldPoint(lat: number, lng: number, hoursAhead = 0) {
  if (hoursAhead > 0) {
    const [model, marine, tide] = await Promise.all([
      fetchModelWind(lat, lng, hoursAhead),
      fetchModelMarine(lat, lng, hoursAhead),
      fetchTide(lat, lng, hoursAhead),
    ]);
    const wx = forecastWeatherFields(model, marine, hoursAhead);
    return {
      point: { lat, lng },
      fetchedAtMs: Date.now(),
      forecastHour: wx.forecastHour,
      sst: { value: null, observedAtMs: null },
      chlor: { value: null, observedAtMs: null },
      wind: wx.wind,
      waves: wx.waves,
      waterTemp: wx.waterTemp,
      airTemp: wx.airTemp,
      pressure: wx.pressure,
      barometer: wx.barometer,
      tide: tidePayload(tide),
      sources: { ...wx.sources, tide: tide.station },
    };
  }
  const [buoy, marine, model, tide] = await Promise.all([
    fetchBuoy(lat, lng),
    fetchModelMarine(lat, lng, 0),
    fetchModelWind(lat, lng, 0),
    fetchTide(lat, lng, hoursAhead),
  ]);
  const live = weatherAtPoint(buoy, model, marine, hoursAhead);
  return {
    point: { lat, lng },
    fetchedAtMs: Date.now(),
    sst: { value: null, observedAtMs: null },
    chlor: { value: null, observedAtMs: null },
    wind: live.wind,
    waves: live.waves,
    waterTemp: buoy?.waterTemp ?? { value: null, observedAtMs: null },
    airTemp: buoy?.airTemp?.value != null ? buoy.airTemp : model.airTemp,
    pressure: live.pressure,
    barometer: live.barometer,
    tide: tidePayload(tide),
    sources: {
      buoy: buoy ? { id: buoy.buoyId, nm: buoy.buoyNm } : null,
      waves: live.wavesFrom === "buoy" && buoy?.waveId ? `NDBC ${buoy.waveId}` : marine.source,
      wind: live.windFrom === "model" ? model.source : (buoy ? `NDBC ${buoy.buoyId}` : model.source),
      tide: tide.station,
    },
  };
}

// When ERDDAP bathy is down, still sample wind/SST on a lattice across the box.
function latticeWaterPoints(
  latMin: number, latMax: number, lngMin: number, lngMax: number, maxPoints = 90,
): number[][] {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const nSide = Math.max(3, Math.ceil(Math.sqrt(maxPoints)));
  const pts: number[][] = [];
  for (let i = 0; i < nSide; i++) {
    for (let j = 0; j < nSide; j++) {
      pts.push([
        a0 + ((i + 0.5) / nSide) * (a1 - a0),
        o0 + ((j + 0.5) / nSide) * (o1 - o0),
      ]);
    }
  }
  return pts.slice(0, maxPoints);
}

async function fetchOpenMeteoSstGrid(
  latMin: number, latMax: number, lngMin: number, lngMax: number, stepDeg = 0.08,
): Promise<{ stepDeg: number; rows: number[][]; source: string }> {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const lats: number[] = [], lons: number[] = [];
  for (let la = a0; la <= a1 + 1e-9; la += stepDeg) {
    for (let ln = o0; ln <= o1 + 1e-9; ln += stepDeg) {
      lats.push(Math.round(la * 1000) / 1000);
      lons.push(Math.round(ln * 1000) / 1000);
    }
  }
  const rows: number[][] = [];
  const atMs = Date.now();
  const batch = 80;
  const jobs: Promise<void>[] = [];
  for (let i = 0; i < lats.length; i += batch) {
    const laSlice = lats.slice(i, i + batch);
    const lnSlice = lons.slice(i, i + batch);
    jobs.push((async () => {
      const url = `${OPEN_METEO_MARINE}?latitude=${laSlice.join(",")}&longitude=${lnSlice.join(",")}`
        + "&current=sea_surface_temperature&temperature_unit=fahrenheit";
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: ERDDAP_HEADERS });
        if (!r.ok) return;
        const d = await r.json();
        const payloads = Array.isArray(d) ? d : [d];
        for (const p of payloads) {
          const la = num(p?.latitude), ln = num(p?.longitude);
          const f = num(p?.current?.sea_surface_temperature);
          if (f == null || la == null || ln == null) continue;
          rows.push([la, ln, Math.round(f * 10) / 10, atMs]);
        }
      } catch { /* batch failed */ }
    })());
  }
  await Promise.all(jobs);
  return { stepDeg, rows, source: "open-meteo-marine-sst" };
}

async function fetchOpenMeteoElevationGrid(
  latMin: number, latMax: number, lngMin: number, lngMax: number, stepDeg = 0.05,
): Promise<BathyOut> {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const lats: number[] = [], lons: number[] = [];
  for (let la = a0; la <= a1 + 1e-9; la += stepDeg) {
    for (let ln = o0; ln <= o1 + 1e-9; ln += stepDeg) {
      lats.push(Math.round(la * 1000) / 1000);
      lons.push(Math.round(ln * 1000) / 1000);
    }
  }
  const rows: unknown[][] = [];
  const batch = 100;
  for (let i = 0; i < lats.length; i += batch) {
    const laSlice = lats.slice(i, i + batch);
    const lnSlice = lons.slice(i, i + batch);
    const url = `${OPEN_METEO_ELEVATION}?latitude=${laSlice.join(",")}&longitude=${lnSlice.join(",")}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: ERDDAP_HEADERS });
      if (!r.ok) continue;
      const d = await r.json();
      const elevs: number[] = d?.elevation ?? [];
      for (let k = 0; k < elevs.length; k++) {
        const alt = num(elevs[k]);
        if (alt == null) continue;
        const depth = alt < 0 ? Math.round(-alt * 10) / 10 : 0;
        rows.push([laSlice[k], lnSlice[k], depth]);
      }
    } catch { /* batch failed */ }
  }
  return { stepDeg, rows, source: "open-meteo-elevation" };
}

async function resolveObservedSstGrid(
  latMin: number, latMax: number, lngMin: number, lngMax: number,
  opts: {
    targetDeg?: number; lookback?: number; timeoutMs?: number; retries?: number; daysBack?: number;
  } = {},
) {
  const mur = await fetchSstRows(latMin, latMax, lngMin, lngMax, opts);
  const murRows = (mur.rows as number[][]).filter((r) => r && r[2] != null);
  if (murRows.length) return { ...mur, rows: murRows, source: SST_DATASET };
  // Historical MUR slider — no Open-Meteo substitute (current model only).
  const histBack = (typeof opts.daysBack === "number" && isFinite(opts.daysBack))
    ? Math.max(0, Math.round(opts.daysBack))
    : 0;
  if (histBack > 0) {
    return { stepDeg: mur.stepDeg, rows: [] as number[][], source: SST_DATASET };
  }
  const step = (typeof opts.targetDeg === "number" && isFinite(opts.targetDeg))
    ? Math.max(0.05, opts.targetDeg) : 0.08;
  const om = await fetchOpenMeteoSstGrid(latMin, latMax, lngMin, lngMax, step);
  if (om.rows.length) return om;
  return { stepDeg: mur.stepDeg, rows: [] as number[][], source: SST_DATASET };
}

function goesThreddsTimeIndex(hoursBack: number): number {
  // AOML's rolling GOES19 THREDDS file often exposes only the newest hour (index 0)
  // when ERDDAP is offline. Older hours need ERDDAP's (last-N*3600) axis.
  return hoursBack <= 0 ? 0 : -1;
}

function parseGoesOpendapAscii(text: string): {
  lats: number[]; lngs: number[]; grid: (number | null)[][]; timeMs: number | null;
} {
  const lats: number[] = [];
  const lngs: number[] = [];
  let grid: (number | null)[][] = [];
  let timeMs: number | null = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("sst.lat")) {
      const vals = lines[i + 1]?.split(",").map((s) => parseFloat(s.trim()))
        .filter((n) => isFinite(n)) ?? [];
      lats.push(...vals);
    } else if (line.startsWith("sst.lon")) {
      const vals = lines[i + 1]?.split(",").map((s) => parseFloat(s.trim()))
        .filter((n) => isFinite(n)) ?? [];
      lngs.push(...vals);
    } else if (line.startsWith("sst.time")) {
      const tRaw = lines[i + 1]?.trim() ?? "";
      const t = parseFloat(tRaw);
      if (isFinite(t) && t > 1e9) timeMs = Math.round(t * 1000);
    } else if (/^\[\d+\]\[\d+\],/.test(line)) {
      const rest = line.replace(/^\[\d+\]\[\d+\],/, "");
      const cells = rest.split(",").map((s) => {
        const t = s.trim();
        if (!t || t === "NaN" || t === "nan") return null;
        const n = parseFloat(t);
        return isFinite(n) ? n : null;
      });
      grid.push(cells);
    }
  }
  return { lats, lngs, grid, timeMs };
}

async function fetchGoesSstPassThredds(
  a0: number, a1: number, o0: number, o1: number, stride: number, stepDeg: number,
  hoursBack: number,
): Promise<GoesPassOut | null> {
  const timeIdx = goesThreddsTimeIndex(hoursBack);
  if (timeIdx < 0) return null;
  const iLat0 = Math.max(0, Math.floor((a0 - GOES_LAT_ORIGIN) / GOES_SST_NATIVE));
  const iLat1 = Math.min(5999, Math.ceil((a1 - GOES_LAT_ORIGIN) / GOES_SST_NATIVE));
  const iLon0 = Math.max(0, Math.floor((o0 - GOES_LNG_ORIGIN) / GOES_SST_NATIVE));
  const iLon1 = Math.min(5899, Math.ceil((o1 - GOES_LNG_ORIGIN) / GOES_SST_NATIVE));
  const url = `${GOES_SST_THREDDS}.ascii?sst[${timeIdx}][${iLat0}:${stride}:${iLat1}][${iLon0}:${stride}:${iLon1}]`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(45000), headers: ERDDAP_HEADERS });
    if (!r.ok) return null;
    const text = await r.text();
    if (!text.includes("sst.sst")) return null;
    const parsed = parseGoesOpendapAscii(text);
    if (!parsed.lats.length || !parsed.lngs.length) return null;
    let observedAtMs = parsed.timeMs;
    if (observedAtMs == null || observedAtMs < 1e12) {
      observedAtMs = Date.now() - hoursBack * 3600000;
    }
    const rows: number[][] = [];
    let cells = 0;
    for (let ri = 0; ri < parsed.grid.length; ri++) {
      const row = parsed.grid[ri];
      for (let ci = 0; ci < row.length; ci++) {
        cells++;
        const c = row[ci];
        if (c == null) continue;
        if (c < -3 || c > 45) continue;
        const la = parsed.lats[ri], ln = parsed.lngs[ci];
        if (la == null || ln == null) continue;
        const f = Math.round((c * 9 / 5 + 32) * 10) / 10;
        rows.push([
          Math.round(la * 1000) / 1000,
          Math.round(ln * 1000) / 1000,
          f,
          observedAtMs,
        ]);
      }
    }
    return {
      stepDeg, rows, observedAtMs, source: GOES_SST_DATASET, hoursBack,
      cloud: rows.length === 0, outside: false, cells, valid: rows.length,
      bounds: { s: a0, n: a1, w: o0, e: o1 },
    };
  } catch {
    return null;
  }
}

type GoesPassOut = {
  stepDeg: number;
  rows: number[][];
  observedAtMs: number | null;
  source: string;
  hoursBack: number;
  cloud: boolean;
  outside: boolean;
  cells: number;
  valid: number;
  bounds: { s: number; n: number; w: number; e: number };
};

// ERDDAP griddap JSON — preferred when AOML has the catalog registered (multi-hour).
async function fetchGoesSstPassErddap(
  a0: number, a1: number, o0: number, o1: number, stride: number, stepDeg: number,
  hoursBack: number,
): Promise<GoesPassOut | null> {
  const timeIdx = hoursBack <= 0 ? "%5B(last)%5D" : `%5B(last-${hoursBack * 3600})%5D`;
  const url = `${GOES_SST_ERDDAP}/${GOES_SST_DATASET}.json?sst${timeIdx}`
    + `%5B(${a0.toFixed(2)}):${stride}:(${a1.toFixed(2)})%5D`
    + `%5B(${o0.toFixed(2)}):${stride}:(${o1.toFixed(2)})%5D`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: ERDDAP_HEADERS });
    if (!r.ok) return null;
    const d = await r.json();
    const cols: string[] = d?.table?.columnNames ?? [];
    const rawRows: unknown[][] = d?.table?.rows ?? [];
    const ti = cols.indexOf("time"), li = cols.indexOf("latitude"), gi = cols.indexOf("longitude"), vi = cols.indexOf("sst");
    let observedAtMs: number | null = null;
    const rows: number[][] = [];
    for (const row of rawRows) {
      if (observedAtMs == null && ti >= 0 && typeof row[ti] === "string") {
        const ms = Date.parse(row[ti] as string);
        if (isFinite(ms)) observedAtMs = ms;
      }
      let c = num(row[vi]);
      if (c == null) continue;
      if (c > 200) c = c - 273.15;
      if (c < -3 || c > 45) continue;
      const la = num(row[li]), ln = num(row[gi]);
      if (la == null || ln == null) continue;
      const f = Math.round((c * 9 / 5 + 32) * 10) / 10;
      const ms = ti >= 0 && typeof row[ti] === "string" ? Date.parse(row[ti] as string) : 0;
      rows.push([
        Math.round(la * 1000) / 1000,
        Math.round(ln * 1000) / 1000,
        f,
        ms || null,
      ]);
    }
    return {
      stepDeg, rows, observedAtMs, source: GOES_SST_DATASET, hoursBack,
      cloud: rows.length === 0, outside: false, cells: rawRows.length, valid: rows.length,
      bounds: { s: a0, n: a1, w: o0, e: o1 },
    };
  } catch {
    return null;
  }
}

// One GOES-19 hour for the map viewport. Clouds stay null (not gap-filled).
// hoursBack 0 is the newest file on the server, which is typically a few
// hours behind the clock. Older hours use the axis units (seconds).
async function fetchGoesSstPass(
  latMin: number, latMax: number, lngMin: number, lngMax: number,
  hoursBack = 0, targetDeg = 0.05,
): Promise<GoesPassOut | null> {
  const back = Math.max(0, Math.min(SST_PASS_MAX_HOURS, Math.round(hoursBack)));
  const a0raw = Math.min(latMin, latMax), a1raw = Math.max(latMin, latMax);
  const o0raw = Math.min(lngMin, lngMax), o1raw = Math.max(lngMin, lngMax);
  const a0 = Math.max(GOES_LAT_MIN, a0raw), a1 = Math.min(GOES_LAT_MAX, a1raw);
  const o0 = Math.max(GOES_LNG_MIN, o0raw), o1 = Math.min(GOES_LNG_MAX, o1raw);
  const stepWant = Math.max(GOES_SST_NATIVE, Math.min(0.10, targetDeg));
  let stride = Math.max(1, Math.round(stepWant / GOES_SST_NATIVE));
  if (!(a1 - a0 >= GOES_SST_NATIVE && o1 - o0 >= GOES_SST_NATIVE)) {
    return {
      stepDeg: stride * GOES_SST_NATIVE, rows: [] as number[][],
      observedAtMs: null, source: GOES_SST_DATASET, hoursBack: back,
      cloud: false, outside: true, cells: 0, valid: 0,
      bounds: { s: a0raw, n: a1raw, w: o0raw, e: o1raw },
    };
  }
  for (let i = 0; i < 12; i++) {
    const nLat = Math.ceil((a1 - a0) / (stride * GOES_SST_NATIVE)) + 1;
    const nLng = Math.ceil((o1 - o0) / (stride * GOES_SST_NATIVE)) + 1;
    if (nLat * nLng <= 8000 || stride >= 10) break;
    stride++;
  }
  const stepDeg = stride * GOES_SST_NATIVE;
  const erddap = await fetchGoesSstPassErddap(a0, a1, o0, o1, stride, stepDeg, back);
  if (erddap && (erddap.valid > 0 || erddap.outside)) return erddap;
  if (back > 0 && !erddap) {
    return {
      stepDeg, rows: [], observedAtMs: null, source: GOES_SST_DATASET, hoursBack: back,
      cloud: true, outside: false, cells: 0, valid: 0,
      bounds: { s: a0, n: a1, w: o0, e: o1 },
    };
  }
  const thredds = await fetchGoesSstPassThredds(a0, a1, o0, o1, stride, stepDeg, back);
  if (thredds) return thredds;
  return erddap;
}

// Bathymetry grid for a box → { stepDeg, rows:[[lat,lng,depthM],…] }.
// US coastal boxes use the CUDEM / BlueTopo mosaic. ETOPO is the backup when
// that mosaic returns nothing.
type BathyOut = { stepDeg: number; rows: unknown[][]; source?: string };


async function fetchEtopoRows(latMin: number, latMax: number, lngMin: number, lngMax: number): Promise<BathyOut> {
  const a0 = Math.max(-89, Math.min(latMin, latMax));
  const a1 = Math.min(89, Math.max(latMin, latMax));
  const o0 = Math.max(-179, Math.min(lngMin, lngMax));
  const o1 = Math.min(179, Math.max(lngMin, lngMax));
  const strideIdx = Math.max(1, Math.round(0.05 / ETOPO_STEP_DEG));
  const url = `${ETOPO_ERDDAP}/${ETOPO_DATASET}.json`
    + `?altitude%5B(${a0}):${strideIdx}:(${a1})%5D%5B(${o0}):${strideIdx}:(${o1})%5D`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(28000), headers: ERDDAP_HEADERS });
    if (!r.ok) return { stepDeg: strideIdx * ETOPO_STEP_DEG, rows: [] as unknown[][], source: "ETOPO" };
    const d = await r.json();
    const cols: string[] = d?.table?.columnNames ?? [];
    const rawRows: unknown[][] = d?.table?.rows ?? [];
    const li = cols.indexOf("latitude"), gi = cols.indexOf("longitude"), ai = cols.indexOf("altitude");
    const rows = rawRows.map((row) => {
      const la = num(row[li]), ln = num(row[gi]), alt = num(row[ai]);
      if (la == null || ln == null) return null;
      const depth = alt != null ? Math.max(0, -alt) : null;
      return [Math.round(la * 1000) / 1000, Math.round(ln * 1000) / 1000, depth];
    }).filter(Boolean) as unknown[][];
    return { stepDeg: strideIdx * ETOPO_STEP_DEG, rows, source: "ETOPO" };
  } catch {
    return { stepDeg: strideIdx * ETOPO_STEP_DEG, rows: [] as unknown[][], source: "ETOPO" };
  }
}

async function fetchBathyRows(latMin: number, latMax: number, lngMin: number, lngMax: number): Promise<BathyOut> {
  // The coastal mosaic is the surveyed depth. Return it as soon as it has
  // rows — do not hold the bite map or a chart click for ETOPO, which lives
  // on a host that can sit until its 28s timeout. ETOPO is only the backup
  // when the mosaic has nothing (outside US coverage, or the mosaic is down).
  // Open-Meteo elevation is a land DEM (0 over the ocean) and is not used.
  const cudem = await fetchDemMosaicRows(latMin, latMax, lngMin, lngMax).catch(() => null);
  if (cudem?.rows?.length) return cudem;
  return fetchEtopoRows(latMin, latMax, lngMin, lngMax);
}

// Chlorophyll spatial grid for a box — freshest real value per cell.
async function fetchChlorRowsWithLookback(
  latMin: number, latMax: number, lngMin: number, lngMax: number, lookback: number,
  dataset = CHL_DATASET,
  native = Number(Deno.env.get("CHL_STEP_DEG") ?? "0.0417"), // DINEOF NRT ~4km grid
  hasAltitude = CHL_HAS_ALTITUDE,
) {
  const a0 = Math.min(latMin, latMax), a1 = Math.max(latMin, latMax);
  const o0 = Math.min(lngMin, lngMax), o1 = Math.max(lngMin, lngMax);
  const targetDeg = Number(Deno.env.get("CHLGRID_DEG") ?? "0.08");
  const strideIdx = Math.max(1, Math.round(targetDeg / native));
  const altIdx = hasAltitude ? "%5B(0.0)%5D" : "";
  const timeIdx = lookback > 0 ? `%5Blast-${lookback}:last%5D` : "%5B(last)%5D";
  const url = `${CHL_ERDDAP}/${dataset}.json`
    + `?${CHL_VAR}${timeIdx}${altIdx}`
    + `%5B(${a1}):${strideIdx}:(${a0})%5D%5B(${o0}):${strideIdx}:(${o1})%5D`;
  try {
    const r = await fetchNoaa(url, 20000);
    if (!r || !r.ok) return { stepDeg: strideIdx * native, rows: [] as unknown[][] };
    const d = await r.json();
    const cols: string[] = d?.table?.columnNames ?? [];
    const rawRows: unknown[][] = d?.table?.rows ?? [];
    const ti = cols.indexOf("time"), li = cols.indexOf("latitude"), gi = cols.indexOf("longitude"), vi = cols.indexOf(CHL_VAR);
    const best = new Map<string, { lat: number; lng: number; v: number; ms: number }>();
    for (const row of rawRows) {
      const v = num(row[vi]);
      if (v == null) continue;
      const la = num(row[li]), ln = num(row[gi]);
      if (la == null || ln == null) continue;
      const ms = ti >= 0 && typeof row[ti] === "string" ? Date.parse(row[ti] as string) : 0;
      const k = `${la.toFixed(3)},${ln.toFixed(3)}`;
      const cur = best.get(k);
      if (!cur || ms > cur.ms) best.set(k, { lat: la, lng: ln, v, ms });
    }
    const rows = [...best.values()].map((c) => [c.lat, c.lng, Math.round(c.v * 1000) / 1000, c.ms]);
    return { stepDeg: strideIdx * native, rows };
  } catch {
    return { stepDeg: strideIdx * native, rows: [] as unknown[][] };
  }
}

async function fetchChlorRows(latMin: number, latMax: number, lngMin: number, lngMax: number) {
  const maxLb = Number(Deno.env.get("CHLGRID_MAX_LOOKBACK") ?? String(CHL_MAX_LOOKBACK));
  const fallback = { stepDeg: Number(Deno.env.get("CHL_STEP_DEG") ?? "0.0417"), rows: [] as unknown[][] };
  // Fire every lookback slice concurrently rather than walking them one at a
  // time. Each ERDDAP call can take up to 20s, so a couple of empty-latest
  // misses used to stack serially (~40-60s). We still prefer the freshest slice
  // that returned data (lowest lookback index) — identical result, less waiting.
  const lbs = Array.from({ length: maxLb + 1 }, (_, i) => i);
  // The single-satellite composite is requested alongside, not after, so a
  // stalled gap-filled feed does not add another round trip.
  const [results, recent] = await Promise.all([
    Promise.all(lbs.map((lb) => fetchChlorRowsWithLookback(latMin, latMax, lngMin, lngMax, lb).catch(() => null))),
    fetchRecentChlorRows(latMin, latMax, lngMin, lngMax),
  ]);
  let primary = null;
  for (const out of results) {
    if (out && out.rows.length > 0) { primary = out; break; }
  }
  if (primary && chlorIsCurrent(newestRowMs(primary.rows))) return primary;
  if (recent.rows.length > 0) return recent;
  return primary ?? results.find((r) => r) ?? fallback;
}

function newestRowMs(rows: unknown[][]) {
  let newest = 0;
  for (const r of rows) {
    const ms = Number(r[3]);
    if (Number.isFinite(ms) && ms > newest) newest = ms;
  }
  return newest || null;
}

// Several days of S-NPP and NOAA-20 dailies, merged on their shared lattice.
// Each cell keeps its newest clear pixel; cells clouded every day stay out,
// and the client fills them from the nearest pixel or the regional median.
async function fetchRecentChlorRows(latMin: number, latMax: number, lngMin: number, lngMax: number) {
  const parts = await Promise.all(CHL_FALLBACK_DATASETS.map((ds) =>
    fetchChlorRowsWithLookback(latMin, latMax, lngMin, lngMax, CHL_FALLBACK_LOOKBACK, ds, CHL_FALLBACK_STEP_DEG, true)
      .catch(() => null)));
  const best = new Map<string, unknown[]>();
  let stepDeg = 0;
  for (const part of parts) {
    if (!part) continue;
    stepDeg = part.stepDeg;
    for (const row of part.rows) {
      const k = `${Number(row[0]).toFixed(3)},${Number(row[1]).toFixed(3)}`;
      const cur = best.get(k);
      if (!cur || Number(row[3]) > Number(cur[3])) best.set(k, row);
    }
  }
  return { stepDeg: stepDeg || CHL_FALLBACK_STEP_DEG * 2, rows: [...best.values()] };
}

// Run an async task over items with bounded concurrency.
async function pool<T, R>(items: T[], limit: number, fn: (it: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const handler = async (req: Request): Promise<Response> => {
  const cors = corsHeaders(req.headers.get("Origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const u = new URL(req.url);
  const mode = u.searchParams.get("mode") || "ocean";

  // ── Real bathymetry grid (CUDEM + ETOPO) for a bounding box ────────────────
  // Returns a coarse grid of real depths so the prediction engine can place
  // species on the correct shelf/break depth instead of a static estimate.
  if (mode === "bathy") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const out = await fetchBathyRows(latMin, latMax, lngMin, lngMax);
    return new Response(JSON.stringify(out), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=604800" },
    });
  }

  // ── RTOFS surface current grid for a bounding box (one request, cached) ─────
  if (mode === "currentgrid") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const hoursAhead = num(u.searchParams.get("hours")) ?? 0;
    const out = await fetchCurrentGrid(latMin, latMax, lngMin, lngMax, hoursAhead);
    if (!out) return json({ error: "Current data unavailable" }, cors, 502);
    return new Response(JSON.stringify(out), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=7200" },
    });
  }

  // ── Gridded wind field for a bounding box (one request, cached) ────────────
  // A fixed-resolution wind grid the client renders identically at every zoom —
  // Windy-style stability — instead of re-sampling per viewport.
  if (mode === "windgrid") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const hoursAhead = num(u.searchParams.get("hours")) ?? 0;
    const out = await fetchWindGrid(latMin, latMax, lngMin, lngMax, hoursAhead);
    return new Response(JSON.stringify({ ...out, hour: Math.round(clamp(hoursAhead, 0, 96) / 3) * 3 }), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=900" },
    });
  }

  // ── SSH altimetry grid — sea-level anomaly + geostrophic currents ───────────
  if (mode === "altimetrygrid") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const hoursAhead = normalizeOceanForecastHour(num(u.searchParams.get("hours")) ?? 0);
    const out = hoursAhead > 0
      ? await fetchRtofsModelAltimetryGrid(latMin, latMax, lngMin, lngMax, hoursAhead)
      : await fetchAltimetryGrid(latMin, latMax, lngMin, lngMax,
        Math.max(0, Math.min(6, Math.round(num(u.searchParams.get("daysBack")) ?? 0))));
    if (!out.rows.length) {
      // Empty 200 + max-age=21600 poisoned the overlay for 6h after a 403:
      // the client painted UNAVAILABLE instantly with no visible spinner.
      return new Response(JSON.stringify(out), {
        status: 502,
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    return new Response(JSON.stringify(out), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" },
    });
  }

  // ── SST grid: hours=0 → observed MUR; hours>0 → RTOFS forecast ───────────
  if (mode === "sstgrid") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const hoursAhead = normalizeOceanForecastHour(num(u.searchParams.get("hours")) ?? 0);
    if (hoursAhead <= 0) {
      // Map overlay may request denser stepDeg when zoomed; lookback=2 keeps
      // the ERDDAP pull light so pans stay snappy (scoring still uses default 4).
      const reqStep = num(u.searchParams.get("stepDeg"));
      const daysBackRaw = num(u.searchParams.get("daysBack"));
      const histBack = daysBackRaw != null
        ? Math.max(0, Math.min(14, Math.round(daysBackRaw)))
        : null;
      const ck = `${latMin.toFixed(2)},${latMax.toFixed(2)},${lngMin.toFixed(2)},${lngMax.toFixed(2)}:${reqStep ?? "auto"}:${histBack ?? "fresh"}`;
      const cached = sstGridCache.get(ck);
      if (cached && Date.now() - cached.atMs < SSTGRID_TTL_MS) {
        return new Response(JSON.stringify(cached.body), {
          headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" },
        });
      }
      const mur = await resolveObservedSstGrid(latMin, latMax, lngMin, lngMax, {
        targetDeg: reqStep ?? undefined,
        lookback: histBack != null ? 0 : 4,
        daysBack: histBack ?? undefined,
        // Fail fast on PFEG MUR so Open-Meteo marine SST can fill the local canvas
        // when ERDDAP is down or stalling (predictinputs already uses ~8 s).
        timeoutMs: sstOverlayMurTimeoutMs(),
        retries: 0,
      });
      const rows = (mur.rows as number[][]).filter((r) => r && r[2] != null);
      if (!rows.length) return json({ error: "SST grid unavailable" }, cors, 502);
      let freshest = 0;
      for (const r of rows) if (r[3] && r[3] > freshest) freshest = r[3] as number;
      const body = {
        stepDeg: mur.stepDeg,
        rows,
        observedAtMs: freshest || null,
        forecastHour: 0,
        source: (mur as { source?: string }).source ?? SST_DATASET,
        _forecast: false,
        ...(histBack != null ? { daysBack: histBack } : {}),
      };
      // Warm instances then serve pans over the same water instantly, which
      // matters a lot when a cold pull costs half a minute.
      sstGridCache.set(ck, { body, atMs: Date.now() });
      if (sstGridCache.size > 48) {
        const oldest = sstGridCache.keys().next().value;
        if (oldest != null) sstGridCache.delete(oldest);
      }
      return new Response(JSON.stringify(body), {
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" },
      });
    }
    const out = await fetchRtofsSstGrid(latMin, latMax, lngMin, lngMax, hoursAhead);
    if (!out) return json({ error: "RTOFS SST forecast unavailable" }, cors, 502);
    return new Response(JSON.stringify(out), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=7200" },
    });
  }

  // ── Hourly GOES-19 SST pass. Display only — bite scores stay on MUR. ────────
  // On-demand subset of one hour. No granules are stored.
  if (mode === "sstpass") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const hoursBack = Math.max(0, Math.min(SST_PASS_MAX_HOURS, Math.round(num(u.searchParams.get("hoursBack")) ?? 0)));
    const reqStep = num(u.searchParams.get("stepDeg")) ?? 0.05;
    const ck = `${latMin.toFixed(2)},${latMax.toFixed(2)},${lngMin.toFixed(2)},${lngMax.toFixed(2)}:${hoursBack}:${reqStep.toFixed(3)}`;
    const ttl = hoursBack === 0 ? SSTPASS_LATEST_TTL_MS : SSTPASS_OLDER_TTL_MS;
    const cached = sstPassCache.get(ck);
    if (cached && Date.now() - cached.atMs < ttl) {
      return new Response(JSON.stringify(cached.body), {
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": hoursBack === 0 ? "public, max-age=600" : "public, max-age=21600" },
      });
    }
    const pass = await fetchGoesSstPass(latMin, latMax, lngMin, lngMax, hoursBack, reqStep);
    if (!pass) return json({ error: "GOES SST pass unavailable" }, cors, 502);
    sstPassCache.set(ck, { body: pass, atMs: Date.now() });
    if (sstPassCache.size > 48) {
      const oldest = sstPassCache.keys().next().value;
      if (oldest != null) sstPassCache.delete(oldest);
    }
    return new Response(JSON.stringify(pass), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": hoursBack === 0 ? "public, max-age=600" : "public, max-age=21600" },
    });
  }

  // ── Chlorophyll spatial+temporal COMPOSITE grid for a bounding box ──────────
  // Satellite chlorophyll is heavily cloud-gapped on any single day/pixel. This
  // fetches a box over the last N daily slices in ONE ERDDAP request and reduces
  // it server-side to the FRESHEST real (non-null) value per cell — a gap-filled
  // composite built only from real measurements. The compact result (one row per
  // cell) is cached at the edge so the client gets dense coverage in one call.
  if (mode === "chlorgrid") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const out = await fetchChlorRows(latMin, latMax, lngMin, lngMax);
    return new Response(JSON.stringify(out), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" },
    });
  }

  // ── COMBINED prediction inputs in ONE request ───────────────────────────────
  // Returns bathymetry grid + gap-filled chlorophyll composite + a batched
  // per-point ocean field (SST/wind/tide/etc), all for one bounding box. This
  // collapses what used to be ~90 per-point requests plus 2 grid requests into a
  // SINGLE cached call. Every value is produced by the exact same source/logic as
  // the per-point endpoint, so accuracy is unchanged — only transport + caching.
  if (mode === "predictinputs") {
    const latMin = num(u.searchParams.get("latMin"));
    const latMax = num(u.searchParams.get("latMax"));
    const lngMin = num(u.searchParams.get("lngMin"));
    const lngMax = num(u.searchParams.get("lngMax"));
    if (latMin == null || latMax == null || lngMin == null || lngMax == null) {
      return json({ error: "latMin,latMax,lngMin,lngMax required" }, cors, 400);
    }
    const maxPoints = Math.max(16, Math.min(40, Math.round(num(u.searchParams.get("maxPoints")) ?? 36)));
    const forecastHour = normalizeOceanForecastHour(num(u.searchParams.get("hours")) ?? 0);
    const useOceanForecast = forecastHour > 0;
    // Altimetry (SSH) feeds the scorer's front fusion. ERDDAP can be slow on a
    // cold cache, so we bound the wait — but NOT so aggressively that a common
    // cold-start returns empty fronts. An empty SSH payload makes offshore
    // edge-seeking bite maps (yellowfin, etc.) score ~SST-only; the next warm
    // request then jumps ~10 pts and relocates hotspots. Client budget is 50s;
    // 32s leaves room for the rest of Promise.all without starving SST/chlor.
    type AltiSoftResult = { grid: AltimetryGrid; status: "ok" | "timeout" | "empty" };
    const altiNone: AltimetryGrid = { stepDeg: ALTIMETRY_STEP, observedAtMs: null, rows: [] };
    const altiSoft: Promise<AltiSoftResult> = useOceanForecast
      ? fetchRtofsModelAltimetryGrid(latMin, latMax, lngMin, lngMax, forecastHour).then((grid) => ({
        grid,
        status: (grid?.rows?.length ? "ok" : "empty") as "ok" | "empty",
      }))
      : Promise.race([
        fetchAltimetryGrid(latMin, latMax, lngMin, lngMax).then((grid): AltiSoftResult => ({
          grid,
          status: grid.rows.length ? "ok" : "empty",
        })),
        new Promise<AltiSoftResult>((res) =>
          setTimeout(() => res({ grid: altiNone, status: "timeout" }), 10000)),
      ]);
    // Grids in parallel (each ONE upstream box request). Bathy also tells us which
    // field points are water so we don't fetch buoy/tide over land.
    const [bathy, chlor, sstGrid, buoyTemps, currentGrid, altiResult] = await Promise.all([
      fetchBathyRows(latMin, latMax, lngMin, lngMax),
      fetchChlorRows(latMin, latMax, lngMin, lngMax),
      useOceanForecast
        ? fetchRtofsSstGrid(latMin, latMax, lngMin, lngMax, forecastHour)
        : resolveObservedSstGrid(latMin, latMax, lngMin, lngMax, {
          // PFEG often hangs for 30s+. Fail fast and use the marine SST fallback.
          timeoutMs: 8000,
          retries: 0,
        }),
      useOceanForecast ? Promise.resolve([] as BuoyTemp[]) : buoyWtmpList(),
      fetchCurrentGrid(latMin, latMax, lngMin, lngMax, forecastHour),
      altiSoft,
    ]);
    const altimetry = altiResult.grid;
    const altimetryStatus = altiResult.status;
    // Correct the high-res SST grid with the nearest live buoy per cell (distance/
    // freshness weighted). Buoys are prefetched once and shared, so this adds no
    // upstream requests. Row shape stays [lat,lng,°F,observedAtMs] for the client.
    // Model-forecast SST skips buoy correction — buoys are current observations.
    const sst = useOceanForecast
      ? {
        stepDeg: sstGrid?.stepDeg ?? 0.0833,
        rows: sstGrid?.rows ?? [],
        ...(sstGrid ? {
          forecastHour: sstGrid.forecastHour,
          source: sstGrid.source,
          _forecast: true as const,
        } : {}),
      }
      : {
        stepDeg: sstGrid!.stepDeg,
        rows: (sstGrid!.rows as number[][]).map((row) => {
          const b = nearestBuoySst(row[0], row[1], buoyTemps);
          const out = blendSst({ value: row[2], observedAtMs: (row[3] as number) ?? null }, b);
          return [row[0], row[1], out.value, out.observedAtMs];
        }),
      };
    // Pick water field points (depth > 0) spread across the box, capped. These
    // only carry wind/tide (buoy + CO-OPS) — SST/chlor come from the grids.
    let water = (bathy.rows as number[][]).filter((r) => typeof r[2] === "number" && (r[2] as number) > 0);
    if (!water.length) {
      water = latticeWaterPoints(latMin, latMax, lngMin, lngMax, maxPoints).map((p) => [p[0], p[1], 100]);
    }
    let fieldPts: number[][] = water;
    if (water.length > maxPoints) {
      const step = water.length / maxPoints;
      fieldPts = Array.from({ length: maxPoints }, (_, i) => water[Math.floor(i * step)]);
    }
    const fieldStepNm = fieldPts.length > 1
      ? Math.max(4, (Math.max(latMax, latMin) - Math.min(latMax, latMin)) * 60 / Math.sqrt(fieldPts.length))
      : 12;
    const field = await pool(fieldPts, 16, async (pt) => {
      const p = await assembleFieldPoint(pt[0], pt[1], forecastHour);
      const cur = sampleCurrentFromGrid(currentGrid, pt[0], pt[1]);
      return { la: pt[0], ln: pt[1], p: { ...p, current: cur } };
    });
    // Never let CDN/browser sticky-cache an incomplete front payload — that is
    // what made Oregon Inlet yellowfin oscillate between high-60s (SST-only)
    // and high-70s (SSH-fused) across two runs a few minutes apart.
    const frontsComplete = altimetryStatus === "ok" && Array.isArray(altimetry?.rows) && altimetry.rows.length > 0;
    const cacheControl = frontsComplete
      ? "public, max-age=1800"
      : "private, no-store";
    return new Response(JSON.stringify({
      bathy, chlor, sst, field, fieldStepNm, forecastHour, current: currentGrid, altimetry,
      altimetryStatus,
      oceanForecast: useOceanForecast,
    }), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": cacheControl },
    });
  }

  // Point modes (ocean/wind) require coordinates.
  const lat = num(u.searchParams.get("lat"));
  const lng = num(u.searchParams.get("lng"));
  if (lat == null || lng == null) return json({ error: "lat and lng required" }, cors, 400);
  const hoursAhead = num(u.searchParams.get("hours")) ?? 0;

  if (mode === "conditions") {
    const payload = await assembleConditions(lat, lng, hoursAhead);
    return new Response(JSON.stringify(payload), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=900" },
    });
  }

  if (mode === "wind") {
    const model = await fetchModelWind(lat, lng, hoursAhead);
    return new Response(JSON.stringify({
      point: { lat, lng },
      fetchedAtMs: Date.now(),
      forecastHour: Math.round(clamp(hoursAhead, 0, 96) / 3) * 3,
      wind: model.wind,
      airTemp: model.airTemp,
      pressure: model.pressure,
      barometer: model.barometer,
      sst: { value: null, observedAtMs: null },
      chlor: { value: null, observedAtMs: null },
      waves: { value: null, observedAtMs: null },
      waterTemp: { value: null, observedAtMs: null },
      tide: { value: null, state: null, observedAtMs: null },
      sources: { wind: model.source },
    }), {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=900" },
    });
  }

  // Single point — identical data to the batched predictinputs field.
  const payload = await assembleOcean(lat, lng, hoursAhead);
  // Cache at the edge for 30 min (these feeds update hourly at most).
  return new Response(JSON.stringify(payload), {
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" },
  });
};

// Serve only when run as the entry module (Supabase edge runtime). Guarding this
// lets the pure helpers (blendSst, nearestBuoySst) be imported by tests without
// starting a server.
if (import.meta.main) Deno.serve(handler);
