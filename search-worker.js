// Drift local destination search worker (Web Worker, 100% on-device, zero external geocoding/autocomplete).
// Decodes OpenFreeMap vector tiles with the pinned ESM imports below. No query text is logged,
// persisted, or sent anywhere; only vector tile requests resolved from the TileJSON template.
import Pbf from "https://cdn.jsdelivr.net/npm/pbf@4.0.1/+esm";
import { VectorTile } from "https://cdn.jsdelivr.net/npm/@mapbox/vector-tile@2.0.3/+esm";

const DEFAULT_TILEJSON = "https://tiles.openfreemap.org/planet";
const SUPPLEMENT_URL = "/search-data/pune-places-2026-12-16-v2.json";
const SUPPLEMENT_TIMEOUT_MS = 6000;
const SUPPLEMENT_RETRY_MS = 10000;
const SUPPLEMENT_DETAIL_Z = 13;
// Pune/PCMC search area with a little padding (west, south, east, north).
const SUPPLEMENT_LOAD_BOUNDS = [73.45, 18.22, 74.22, 18.90];
const FETCH_TIMEOUT_MS = 6000;
const TILEJSON_TIMEOUT_MS = 8000;
const MAX_FETCH_CONCURRENCY = 6;
const MAX_CACHE_TILES = 90;
const MAX_ZOOM = 14;
const MAX_ROAD_ANCHORS = 12;
const ROAD_MERGE_M = 1800;
const ROAD_ANCHOR_DEDUPE_M = 25;
const ENTITY_MERGE_M = 300;
const SEED_CAP = 400;
const RESULT_TOP = 8;
const NEARBY_TOP = 5;
const AREA_LOCAL_RADIUS_M = 3000;
const AREA_CITY_RADIUS_M = 15000;
const DEG2RAD = Math.PI / 180;
const EARTH_R = 6371008.8;

const SEED_LAYERS = new Set(["poi", "transportation_name", "place", "park", "water_name", "waterway", "aerodrome_label"]);
const UTILITY_CATEGORIES = new Set(["ATM", "Parking", "Gate", "Bollard", "Waste Basket", "Bicycle Parking", "Bench", "Drinking Water", "Toilets", "Post Box", "Recycling", "Telephone", "Utility"]);
const NOTABLE_CATEGORIES = new Set(["Park", "Garden", "Landmark", "Water", "Airport", "Station", "Bus Stop", "Hospital", "Clinic", "College", "University", "School", "Place of Worship", "Hotel", "Mall", "Market", "Supermarket", "Stadium", "Museum", "Attraction", "Theatre", "Cinema", "Library", "Monument", "Memorial", "Zoo", "Viewpoint", "Temple", "Mosque", "Church"]);
const ROAD_GROUP_BONUS = { major: 95, arterial: 55, local: 18 };
const ROAD_MAJOR_CLASSES = new Set(["motorway", "trunk", "primary"]);
const ROAD_MAJOR_GROUPS = new Set(["motorway", "trunk", "primary"]);
const ROAD_ARTERIAL_GROUPS = new Set(["secondary", "tertiary"]);

// ---------------------------------------------------------------------------
// Tile template + tile LRU / in-flight dedupe / concurrency limiter
// ---------------------------------------------------------------------------
const templateStates = new Map(); // tileJsonUrl -> { status: "pending"|"ok"|"fail", promise, template }
const tileCache = new Map(); // tileKey -> compact decoded entries (LRU, bounded)
const knownTiles = new Set(); // tileKeys ever settled (even if evicted from LRU; index retains data)
const inFlightTiles = new Map(); // tileKey -> Promise
let fetchActive = 0;
const fetchQueue = [];
const warmInFlightCenters = new Map(); // centerKey -> Promise
let warmingSessions = 0;
let expansionCount = 0;
const expansionsInFlight = new Map(); // expansionKey -> Promise

// ---------------------------------------------------------------------------
// In-memory index (never persisted)
// ---------------------------------------------------------------------------
const entities = new Map(); // id -> entity
const entityByKey = new Map(); // `${normName}|${category}` -> [entity, ...]
const roadsByKey = new Map(); // `${normName}|${group}` -> [road, ...]
const roadList = []; // every road object (for iteration)
const places = []; // compact place nodes {name,en,latin,norm,lat,lng,cls}
const placeKeys = new Map(); // `${norm}|${lat.toFixed(2)}|${lng.toFixed(2)}` -> place node
const seedSeen = new Set();
let seedCount = 0;
let nextEntityId = 1;
let activeQuery = null; // latest query only (older reqIds are ignored by the app)
let activeExpansion = null; // { key, reqId }
let supplementState = "idle"; // idle | loading | ready | fail
let supplementPromise = null;
let supplementCount = 0;
let supplementRetryAt = 0;

function fetchWithTimeout(url, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  return fetch(url, { signal: ac.signal }).finally(() => clearTimeout(timer));
}

function centerInSupplementBounds(center) {
  if (!Array.isArray(center) || center.length < 2) return false;
  const lng = center[0], lat = center[1];
  return Number.isFinite(lng) && Number.isFinite(lat) &&
    lng >= SUPPLEMENT_LOAD_BOUNDS[0] && lng <= SUPPLEMENT_LOAD_BOUNDS[2] &&
    lat >= SUPPLEMENT_LOAD_BOUNDS[1] && lat <= SUPPLEMENT_LOAD_BOUNDS[3];
}

function supplementWaiting(center) {
  return supplementState === "loading" && centerInSupplementBounds(center);
}

function maybeStartSupplement(center) {
  if (!centerInSupplementBounds(center)) return;
  if (supplementState === "ready" || supplementState === "loading") return;
  if (supplementState === "fail" && Date.now() < supplementRetryAt) return;
  startSupplementLoad();
}

function startSupplementLoad() {
  if (supplementState === "loading") return supplementPromise;
  if (supplementState === "ready") return Promise.resolve();
  supplementState = "loading";
  const p = (async () => {
    try {
      const res = await fetchWithTimeout(SUPPLEMENT_URL, SUPPLEMENT_TIMEOUT_MS);
      if (!res || !res.ok) throw new Error("Supplement HTTP " + (res ? res.status : "error"));
      const data = await res.json();
      ingestSupplement(data);
      supplementState = "ready";
      supplementRetryAt = 0;
    } catch (_) {
      supplementState = "fail";
      supplementRetryAt = Date.now() + SUPPLEMENT_RETRY_MS;
    } finally {
      supplementPromise = null;
      // Wake a query that was waiting on the fix-sized Pune asset before settling.
      if (activeQuery && activeQuery.phase === "waiting-inner") onCenterSettled();
      emitStatus();
    }
  })();
  supplementPromise = p;
  return p;
}

function acquireFetchSlot() {
  if (fetchActive < MAX_FETCH_CONCURRENCY) {
    fetchActive++;
    return Promise.resolve();
  }
  return new Promise(resolve => fetchQueue.push(resolve));
}

function releaseFetchSlot() {
  fetchActive = Math.max(0, fetchActive - 1);
  if (fetchQueue.length) {
    fetchActive++;
    const next = fetchQueue.shift();
    next();
  }
}

function normalizeTileJsonUrl(u) {
  return typeof u === "string" && u.trim() ? u.trim() : DEFAULT_TILEJSON;
}

function ensureTemplate(tileJsonUrl) {
  const key = normalizeTileJsonUrl(tileJsonUrl);
  let st = templateStates.get(key);
  if (st) return st;
  st = { status: "pending", template: null, promise: null };
  templateStates.set(key, st);
  st.promise = (async () => {
    try {
      const res = await fetchWithTimeout(key, TILEJSON_TIMEOUT_MS);
      if (!res.ok) throw new Error("TileJSON HTTP " + res.status);
      const data = await res.json();
      let tpl = Array.isArray(data?.tiles) ? data.tiles.find(t => typeof t === "string" && t.includes("{z}")) : null;
      if (!tpl) throw new Error("No tile template");
      try {
        // Resolve relative templates against the TileJSON URL, but keep {z}/{x}/{y} placeholders literal.
        tpl = new URL(tpl, key).toString().replace(/%7B/gi, "{").replace(/%7D/gi, "}");
      } catch (_) { /* keep original */ }
      st.template = tpl;
      st.status = "ok";
      return tpl;
    } catch (_) {
      st.status = "fail";
      st.template = null;
      return null;
    }
  })();
  return st;
}

function getTemplateIfReady(tileJsonUrl) {
  const st = templateStates.get(normalizeTileJsonUrl(tileJsonUrl));
  return st && st.status === "ok" ? st.template : null;
}

function lruGetTile(key) {
  const val = tileCache.get(key);
  if (val === undefined) return undefined;
  tileCache.delete(key);
  tileCache.set(key, val);
  return val;
}

function lruSetTile(key, val) {
  if (tileCache.has(key)) tileCache.delete(key);
  tileCache.set(key, val);
  while (tileCache.size > MAX_CACHE_TILES) {
    const oldest = tileCache.keys().next().value;
    tileCache.delete(oldest);
  }
}

function tileKeyFor(tpl, z, x, y) {
  return `${tpl}|${z}/${x}/${y}`;
}

function lngToTileX(lng, z) {
  const n = 1 << z;
  return Math.max(0, Math.min(n - 1, Math.floor(((lng + 180) / 360) * n)));
}

function latToTileY(lat, z) {
  const n = 1 << z;
  const clamped = Math.max(-85.051129, Math.min(85.051129, lat));
  const rad = clamped * DEG2RAD;
  return Math.max(0, Math.min(n - 1, Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n)));
}

function tileXYToLngLat(x, y, z, tx, ty, extent) {
  const n = 1 << z;
  const lng = ((tx + x / extent) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + y / extent)) / n)));
  return [lng, latRad / DEG2RAD];
}

function haversineM(aLng, aLat, bLng, bLat) {
  const dLat = (bLat - aLat) * DEG2RAD;
  const dLng = (bLng - aLng) * DEG2RAD;
  const s1 = Math.sin(dLat * 0.5);
  const s2 = Math.sin(dLng * 0.5);
  const h = s1 * s1 + Math.cos(aLat * DEG2RAD) * Math.cos(bLat * DEG2RAD) * s2 * s2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function fm(d) {
  return d < 1000 ? Math.round(d / 10) * 10 + " m" : (d / 1000).toFixed(1) + " km";
}

function validLatLng(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

function validPair(p) {
  return Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) &&
    p[1] >= -90 && p[1] <= 90 && p[0] >= -180 && p[0] <= 180;
}

// ---------------------------------------------------------------------------
// Local coordinate + map-link parser (synchronous, zero network)
// ---------------------------------------------------------------------------
const RAW_COORD_RE = /^([+-]?\d{1,3}(?:\.\d+)?)\s*(?:,|\s)\s*([+-]?\d{1,3}(?:\.\d+)?)$/;

function safeDecode(s) {
  try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch (_) { return s; }
}

function numsToLatLng(a, b) {
  const lat = Number(a), lng = Number(b);
  return validLatLng(lat, lng) ? { lat, lng } : null;
}

function parseCoordParam(val, strictStart) {
  if (typeof val !== "string") return null;
  const v = safeDecode(val).trim();
  const re = strictStart
    ? /^(?:loc:)?\s*([+-]?\d{1,3}(?:\.\d+)?)\s*,\s*([+-]?\d{1,3}(?:\.\d+)?)(?:\s|$|[(@])/i
    : /([+-]?\d{1,3}(?:\.\d+)?)\s*,\s*([+-]?\d{1,3}(?:\.\d+)?)/;
  const m = v.match(re);
  return m ? numsToLatLng(m[1], m[2]) : null;
}

function parseLocalCoords(text) {
  if (typeof text !== "string") return null;
  let t = text.trim();
  if (!t) return null;
  const raw = t.match(RAW_COORD_RE);
  if (raw) {
    const c = numsToLatLng(raw[1], raw[2]);
    return c ? { kind: "coords", lat: c.lat, lng: c.lng } : { kind: "invalid-coords" };
  }
  const geo = t.match(/^geo:([+-]?\d{1,3}(?:\.\d+)?),([+-]?\d{1,3}(?:\.\d+)?)(?:[;?][^#]*)?$/i);
  if (geo) {
    const c = numsToLatLng(geo[1], geo[2]);
    return c ? { kind: "coords", lat: c.lat, lng: c.lng } : { kind: "invalid-coords" };
  }
  // Only parse URLs that carry a URL scheme or explicit map host.
  const looksUrl = /^https?:\/\//i.test(t) || /(?:google\.[a-z.]+\/maps|maps\.google|maps\.apple|openstreetmap\.org|osm\.org|maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(t);
  if (!looksUrl) return null;
  const decoded = safeDecode(t);
  const tryPair = (a, b) => numbersPair(a, b);
  function numbersPair(a, b) {
    const c = numsToLatLng(a, b);
    return c ? { kind: "coords", lat: c.lat, lng: c.lng } : null;
  }
  let m;
  // Google place pin !3dLAT!4dLNG
  m = decoded.match(/!3d([+-]?\d{1,3}(?:\.\d+)?)!4d([+-]?\d{1,3}(?:\.\d+)?)/);
  if (m) { const r = tryPair(m[1], m[2]); if (r) return r; }
  // Google /@LAT,LNG
  m = decoded.match(/@([+-]?\d{1,3}(?:\.\d+)?),([+-]?\d{1,3}(?:\.\d+)?)(?:[,/]|\b)/);
  if (m) { const r = tryPair(m[1], m[2]); if (r) return r; }
  // Query-ish params
  const params = {};
  const qIdx = decoded.indexOf("?");
  let qs = qIdx >= 0 ? decoded.slice(qIdx + 1) : "";
  const hashIdx = qs.indexOf("#");
  if (hashIdx >= 0) qs = qs.slice(0, hashIdx);
  for (const part of qs.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).toLowerCase();
    const v = part.slice(eq + 1);
    if (!(k in params)) params[k] = v;
  }
  if (params.mlat !== undefined && params.mlon !== undefined) {
    const r = tryPair(safeDecode(params.mlat).trim(), safeDecode(params.mlon).trim());
    if (r) return r;
  }
  for (const k of ["q", "query", "ll", "sll", "destination", "daddr", "center", "viewpoint"]) {
    if (params[k] !== undefined) {
      const r = parseCoordParam(params[k], k === "q" || k === "query" || k === "ll" || k === "destination");
      if (r) return { kind: "coords", lat: r.lat, lng: r.lng };
    }
  }
  // OSM #map=z/lat/lng
  m = decoded.match(/#map=\d+(?:\.\d+)?\/([+-]?\d{1,3}(?:\.\d+)?)\/([+-]?\d{1,3}(?:\.\d+)?)/);
  if (m) { const r = tryPair(m[1], m[2]); if (r) return r; }
  return { kind: "unparsed-map-url" };
}

function isShortMapLink(text) {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t || /\s/.test(t)) return false;
  return /^(?:https?:\/\/)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|maps\.apple(?:\.com)?)(?:\/|\?|#|$)/i.test(t);
}

// ---------------------------------------------------------------------------
// Text normalization + abbreviations + script detection
// ---------------------------------------------------------------------------
const ABBREV = {
  rd: "road", st: "street", ave: "avenue", ln: "lane", hwy: "highway",
  hosp: "hospital", stn: "station", pk: "park", univ: "university", sq: "square",
  mg: "marg", chauk: "chowk", chowck: "chowk"
};

// Filler words ignored while matching a longer query ("school in Pimple Gurav").
const QUERY_FILLER = new Set(["in", "near", "at", "by", "the", "of", "and"]);

// Extra searchable keywords for common supplement categories.
const CATEGORY_KEYWORDS = {
  Apartment: ["apartments", "flat", "flats", "housing society", "residential society"],
  School: ["schools"],
  Hospital: ["hospitals"],
  Hotel: ["hotels"],
  Restaurant: ["restaurants"],
  College: ["colleges"],
  Park: ["parks"],
  Cafe: ["cafes", "coffee"],
  "Place of Worship": ["temple", "temples", "church", "churches", "mosque", "mosques"]
};

function pluralizeWord(word) {
  if (!word) return "";
  if (/(s|x|z|ch|sh)$/.test(word)) return word + "es";
  if (/[^aeiou]y$/.test(word)) return word.slice(0, -1) + "ies";
  return word + "s";
}

const categoryKeywordCache = new Map();
function categoryKeywordAliases(category) {
  const raw = cleanStr(category);
  if (!raw) return [];
  let cached = categoryKeywordCache.get(raw);
  if (cached) return cached;
  cached = [];
  if (raw !== "Place") {
    const base = normalizeText(raw);
    if (base) {
      const out = new Set([base]);
      const extra = CATEGORY_KEYWORDS[raw];
      if (extra) for (const k of extra) out.add(normalizeText(k));
      else {
        const toks = base.split(" ");
        const last = toks[toks.length - 1];
        const plural = pluralizeWord(last);
        if (plural && plural !== last) out.add([...toks.slice(0, -1), plural].join(" "));
      }
      cached = [...out].filter(Boolean);
    }
  }
  categoryKeywordCache.set(raw, cached);
  return cached;
}

function normalizeText(s) {
  if (typeof s !== "string") return "";
  let t = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  t = t.replace(/['’`]/g, "").replace(/[।॥]/g, " ").replace(/&/g, " and ").replace(/[^a-z0-9\u0080-\uffff]+/g, " ");
  t = t.replace(/\s+/g, " ").trim();
  return t;
}

function expandTokens(tokens) {
  const out = [];
  for (const tok of tokens) {
    if (!tok) continue;
    if (ABBREV[tok]) out.push(ABBREV[tok]);
    else out.push(tok);
  }
  return out;
}

function tokenizeNormalized(s) {
  const n = normalizeText(s);
  if (!n) return [];
  return expandTokens(n.split(" "));
}

function aliasVariants(raw) {
  const base = normalizeText(raw);
  if (!base) return [];
  const toks = base.split(" ");
  const exp = expandTokens(toks);
  const uniq = new Set();
  const canonical = exp.join(" ");
  uniq.add(canonical);
  // marg <-> road equivalence: also index/produce a variant with every marg rendered as road.
  let altChanged = false;
  const alt = exp.map(t => {
    if (t === "marg") { altChanged = true; return "road"; }
    return t;
  });
  if (altChanged) uniq.add(alt.join(" "));
  // Keep the unexpanded variant too, in case a token is matched literally.
  const unexpJoined = toks.join(" ");
  if (unexpJoined !== canonical) uniq.add(unexpJoined);
  return [...uniq].filter(Boolean);
}

function scriptOf(s) {
  if (typeof s !== "string") return "";
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f)) return "latin";
    if (cp >= 0x0900 && cp <= 0x097f) return "devanagari";
    if (cp >= 0x0980 && cp <= 0x09ff) return "bengali";
    if (cp >= 0x0a00 && cp <= 0x0a7f) return "gurmukhi";
    if (cp >= 0x0a80 && cp <= 0x0aff) return "gujarati";
    if (cp >= 0x0b80 && cp <= 0x0bff) return "tamil";
    if (cp >= 0x0c00 && cp <= 0x0c7f) return "telugu";
    if (cp >= 0x0c80 && cp <= 0x0cff) return "kannada";
    if (cp >= 0x0d00 && cp <= 0x0d7f) return "malayalam";
    if (cp >= 0x0600 && cp <= 0x06ff) return "arabic";
    if (cp >= 0x0590 && cp <= 0x05ff) return "hebrew";
    if (cp >= 0x0400 && cp <= 0x04ff) return "cyrillic";
    if (cp >= 0x0370 && cp <= 0x03ff) return "greek";
    if (cp >= 0x4e00 && cp <= 0x9fff) return "cjk";
  }
  return "";
}

function queryScript(query) {
  const sc = scriptOf(query || "");
  return sc === "latin" ? "latin" : sc;
}

// ---------------------------------------------------------------------------
// Feature decoding -> compact decoded records -> merged in-memory index
// ---------------------------------------------------------------------------
function cleanStr(v) {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

function extractNames(p) {
  const raw = cleanStr(p.name);
  const en = cleanStr(p["name:en"]) || cleanStr(p.name_en);
  const latin = cleanStr(p["name:latin"]) || cleanStr(p.name_latin) || cleanStr(p.name_int);
  const intl = cleanStr(p.name_int);
  if (!raw && !en && !latin) return null;
  return { raw: raw || en || latin, en: en || "", latin: latin || "", intl: intl || "" };
}

function titleWords(s) {
  return String(s || "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\b\w/g, c => c.toUpperCase());
}

function categoryForPoi(cls, subclass) {
  const c = String(cls || "").toLowerCase();
  const s = String(subclass || "").toLowerCase();
  const key = s || c;
  switch (key) {
    case "hospital": case "clinic": case "doctors": case "doctor": case "medical": return "Hospital";
    case "dentist": return "Dentist";
    case "pharmacy": return "Pharmacy";
    case "cafe": return "Cafe";
    case "fast_food": return "Fast Food";
    case "restaurant": return "Restaurant";
    case "bar": case "pub": case "beer": return "Bar";
    case "bakery": return "Bakery";
    case "ice_cream": return "Ice Cream";
    case "bus": case "bus_stop": case "bus_station": return "Bus Stop";
    case "railway_station": case "train_station": case "station": case "tram_stop": case "halt": return "Station";
    case "ferry_terminal": return "Ferry Terminal";
    case "park": case "garden": case "nature_reserve": case "wood": case "forest": return "Park";
    case "playground": return "Playground";
    case "stadium": case "pitch": case "sports_centre": return "Stadium";
    case "school": case "kindergarten": return "School";
    case "college": return "College";
    case "university": return "University";
    case "library": return "Library";
    case "bank": return "Bank";
    case "atm": return "ATM";
    case "office": return "Office";
    case "lodging": case "hotel": case "motel": case "hostel": case "guest_house": return "Hotel";
    case "place_of_worship": case "hindu": case "muslim": case "christian": case "buddhist": case "jewish": case "temple": case "mosque": case "church": return "Place of Worship";
    case "artwork": case "attraction": case "monument": case "memorial": case "viewpoint": case "tourism":
    case "castle": case "fort": case "palace": case "ruins": case "archaeological_site": case "manor": return "Landmark";
    case "museum": return "Museum";
    case "theatre": return "Theatre";
    case "cinema": return "Cinema";
    case "zoo": return "Zoo";
    case "shop": return "Shop";
    case "supermarket": return "Supermarket";
    case "mall": return "Mall";
    case "marketplace": return "Market";
    case "gate": return "Gate";
    case "bollard": return "Bollard";
    case "waste_basket": return "Waste Basket";
    case "bicycle_parking": return "Bicycle Parking";
    case "parking": return "Parking";
    case "bench": return "Bench";
    case "drinking_water": return "Drinking Water";
    case "toilets": return "Toilets";
    case "post_box": return "Post Box";
    case "recycling": return "Recycling";
    case "telephone": return "Telephone";
    case "fountain": return "Fountain";
    default: return titleWords(s || c || "Place") || "Place";
  }
}

function roadGroup(cls) {
  const c = String(cls || "").toLowerCase();
  if (ROAD_MAJOR_GROUPS.has(c)) return "major";
  if (ROAD_ARTERIAL_GROUPS.has(c)) return "arterial";
  return "local";
}

function recordNames(r) {
  return [r.raw, r.en, r.latin, r.intl].filter(Boolean);
}

function addAliasesFromNames(set, r) {
  for (const nm of recordNames(r)) {
    for (const v of aliasVariants(nm)) set.add(v);
  }
}

function thinAnchors(anchors, max) {
  const deduped = [];
  for (const a of anchors) {
    let dup = false;
    for (let i = deduped.length - 1; i >= 0 && i >= deduped.length - 24; i--) {
      if (haversineM(a[0], a[1], deduped[i][0], deduped[i][1]) < ROAD_ANCHOR_DEDUPE_M) { dup = true; break; }
    }
    if (!dup) deduped.push(a);
  }
  if (deduped.length <= max) return deduped;
  const out = [];
  for (let i = 0; i < max; i++) {
    const idx = Math.round((i * (deduped.length - 1)) / (max - 1));
    const p = deduped[idx];
    if (!out.some(q => q === p)) out.push(p);
  }
  return out;
}

function addRoad(r) {
  if (!r || !Array.isArray(r.anchors) || !r.anchors.length) return;
  const normKey = aliasVariants(r.raw)[0] || normalizeText(r.raw);
  if (!normKey) return;
  const group = roadGroup(r.cls);
  const key = `${normKey}|${group}`;
  let list = roadsByKey.get(key);
  if (!list) { list = []; roadsByKey.set(key, list); }
  const matches = [];
  for (const road of list) {
    let near = false;
    for (const a of r.anchors) {
      for (const b of road.anchors) {
        if (haversineM(a[0], a[1], b[0], b[1]) <= ROAD_MERGE_M) { near = true; break; }
      }
      if (near) break;
    }
    if (near) matches.push(road);
  }
  let target;
  if (matches.length) {
    target = matches[0];
    for (let i = 1; i < matches.length; i++) {
      const other = matches[i];
      for (const a of other.anchors) target.anchors.push(a);
      for (const al of other.aliases) target.aliases.add(al);
      if (other.rank < target.rank) target.rank = other.rank;
      if (other.detail > target.detail) {
        target.detail = other.detail;
        if (other.en) target.en = other.en;
        if (other.latin) target.latin = other.latin;
        if (other.raw) target.rawName = other.rawName;
      }
      const idx = list.indexOf(other);
      if (idx >= 0) list.splice(idx, 1);
      const gi = roadList.indexOf(other);
      if (gi >= 0) roadList.splice(gi, 1);
    }
    target.anchors = thinAnchors(target.anchors.concat(r.anchors), MAX_ROAD_ANCHORS);
  } else {
    target = {
      kind: "road", category: "Road", group, key,
      rawName: r.raw, en: r.en || "", latin: r.latin || "",
      aliases: new Set(), anchors: thinAnchors(r.anchors, MAX_ROAD_ANCHORS),
      rank: Number.isFinite(Number(r.rank)) ? Number(r.rank) : 99,
      cls: r.cls || "", subclass: r.subclass || "",
      detail: r.z || 0
    };
    list.push(target);
    roadList.push(target);
  }
  addAliasesFromNames(target.aliases, r);
  if (typeof r.ref === "string" && r.ref) {
    for (const part of r.ref.split(/[;,]/)) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      for (const v of aliasVariants(cleaned)) target.aliases.add(v);
      target.aliases.add(normalizeText(cleaned));
    }
  }
  const rk = Number(r.rank);
  if (Number.isFinite(rk) && rk < target.rank) target.rank = rk;
}

function addEntityRecord(r) {
  if (!r || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)) return;
  const layer = r.l;
  let kind = "poi", category = "Place";
  if (layer === "place") { kind = "area"; category = "Area"; }
  else if (layer === "aerodrome_label") { kind = "poi"; category = "Airport"; }
  else if (layer === "park") { kind = "poi"; category = "Park"; }
  else if (layer === "water_name" || layer === "waterway") { kind = "poi"; category = "Water"; }
  else if (layer === "poi") { kind = "poi"; category = categoryForPoi(r.cls, r.subclass); }
  else if (layer === "supplement") { kind = "poi"; category = cleanStr(r.category) || "Place"; }
  else return;
  const normName = normalizeText(r.raw);
  if (!normName) return;
  const key = `${normName}|${category}`;
  let list = entityByKey.get(key);
  if (!list) { list = []; entityByKey.set(key, list); }
  let target = null;
  for (const ent of list) {
    if (haversineM(r.lng, r.lat, ent.lng, ent.lat) <= ENTITY_MERGE_M) { target = ent; break; }
  }
  const incomingDetail = r.z || 0;
  const incomingSpec = r.subclass ? 1 : 0;
  if (!target) {
    target = {
      id: nextEntityId++, kind, category, layer,
      rawName: r.raw, en: r.en || "", latin: r.latin || "",
      aliases: new Set(), lat: r.lat, lng: r.lng, pts: Array.isArray(r.pts) ? r.pts.slice(0, 3) : null,
      rank: Number.isFinite(Number(r.rank)) ? Number(r.rank) : 99,
      cls: r.cls || "", subclass: r.subclass || "",
      detail: incomingDetail, spec: incomingSpec,
      supplementOnly: layer === "supplement"
    };
    entities.set(target.id, target);
    list.push(target);
  } else {
    if (!target.en && r.en) target.en = r.en;
    if (!target.latin && r.latin) target.latin = r.latin;
    const betterCoord = incomingDetail > target.detail || (incomingDetail === target.detail && incomingSpec > target.spec);
    if (betterCoord) {
      if (r.lat !== undefined && r.lng !== undefined) { target.lat = r.lat; target.lng = r.lng; }
      target.pts = Array.isArray(r.pts) ? r.pts.slice(0, 3) : null;
      if (r.en) target.en = r.en;
      if (r.latin) target.latin = r.latin;
      if (r.raw) target.rawName = r.raw;
      if (r.subclass) target.subclass = r.subclass;
      if (r.cls) target.cls = r.cls;
    }
    if (incomingDetail > target.detail) target.detail = incomingDetail;
    if (incomingSpec > target.spec) target.spec = incomingSpec;
    if (layer !== "supplement") target.supplementOnly = false;
    const rk = Number(r.rank);
    if (Number.isFinite(rk) && rk < target.rank) target.rank = rk;
  }
  addAliasesFromNames(target.aliases, r);
  if (Array.isArray(r.aliases)) {
    for (const a of r.aliases) {
      const cleaned = cleanStr(a);
      if (!cleaned) continue;
      for (const v of aliasVariants(cleaned)) target.aliases.add(v);
    }
  }
  if (layer === "aerodrome_label") {
    for (const code of [r.iata, r.icao]) {
      const c = cleanStr(code);
      if (c) target.aliases.add(normalizeText(c));
    }
  }
  if (layer === "place") addPlaceNode(r, target);
}

function addPlaceNode(r, ent) {
  const norm = normalizeText(r.raw);
  if (!norm) return;
  const pk = `${norm}|${r.lat.toFixed(2)}|${r.lng.toFixed(2)}`;
  let node = placeKeys.get(pk);
  if (!node) {
    node = {
      norm, name: r.raw, en: r.en || "", latin: r.latin || "",
      lat: r.lat, lng: r.lng, cls: String(r.cls || "").toLowerCase(), detail: r.z || 0
    };
    placeKeys.set(pk, node);
    places.push(node);
  } else {
    if (r.en) node.en = r.en;
    if (r.latin) node.latin = r.latin;
    if ((r.z || 0) > node.detail) { node.detail = r.z || 0; node.name = r.raw; node.cls = String(r.cls || "").toLowerCase(); node.lat = r.lat; node.lng = r.lng; }
  }
}

function ingestDecoded(decoded) {
  if (!Array.isArray(decoded) || !decoded.length) return;
  for (const d of decoded) {
    if (d.l === "transportation_name") addRoad(d);
    else addEntityRecord(d);
  }
}

// Fixed, same-origin Pune/PCMC places asset. Fetching it never includes query
// text or coordinates; validation happens before any records are indexed.
function ingestSupplement(data) {
  if (!data || typeof data !== "object" || data.v !== 1 || !Array.isArray(data.features)) {
    throw new Error("Invalid Pune supplement");
  }
  const records = [];
  for (const f of data.features) {
    if (!f || typeof f !== "object") continue;
    const raw = cleanStr(f.n), category = cleanStr(f.c);
    const lat = Number(f.y), lng = Number(f.x);
    if (!raw || !category || !validLatLng(lat, lng)) continue;
    const aliases = Array.isArray(f.a)
      ? f.a.filter(a => typeof a === "string").map(a => cleanStr(a)).filter(Boolean).slice(0, 16)
      : [];
    for (const kw of categoryKeywordAliases(category)) aliases.push(kw);
    const rank = Number(f.r);
    records.push({
      l: "supplement", raw, en: cleanStr(f.e), latin: "", intl: "",
      category, cls: "", subclass: "", rank: Number.isFinite(rank) ? rank : 99,
      lat, lng, z: SUPPLEMENT_DETAIL_Z, aliases
    });
  }
  if (!records.length) throw new Error("Empty Pune supplement");
  for (const r of records) addEntityRecord(r);
  supplementCount += records.length;
}

// Ingest main-thread map source features so typing works before tiles arrive.
function ingestSeeds(seeds) {
  if (!Array.isArray(seeds)) return;
  let added = 0;
  for (const s of seeds) {
    if (added >= SEED_CAP) break;
    if (!s || typeof s !== "object") continue;
    const lat = Number(s.lat), lng = Number(s.lng);
    if (!validLatLng(lat, lng)) continue;
    const layer = typeof s.layer === "string" ? s.layer : "";
    if (!SEED_LAYERS.has(layer)) continue;
    const name = cleanStr(s.name) || cleanStr(s.name_en) || cleanStr(s.name_latin);
    if (!name) continue;
    const cls = cleanStr(s.class).toLowerCase();
    const subclass = cleanStr(s.subclass).toLowerCase();
    const rankNum = Number(s.rank);
    const rank = Number.isFinite(rankNum) ? rankNum : undefined;
    const key = `${layer}|${name}|${lat.toFixed(4)},${lng.toFixed(4)}|${cls}|${subclass}`;
    if (seedSeen.has(key)) continue;
    seedSeen.add(key);
    added++;
    seedCount++;
    const r = {
      l: layer, raw: name, en: cleanStr(s.name_en), latin: cleanStr(s.name_latin), intl: "",
      cls, subclass, rank, lat, lng, z: 15
    };
    if (layer === "transportation_name") {
      r.anchors = [[lng, lat]];
      r.ref = cleanStr(s.ref);
      addRoad(r);
    } else {
      addEntityRecord(r);
    }
  }
}

// -- Geometry helpers --------------------------------------------------------
function featurePoints(feat, layer, tx, ty, z) {
  const extent = layer.extent || 4096;
  let geom;
  try { geom = feat.loadGeometry(); } catch (_) { return null; }
  if (!geom || !geom.length) return null;
  const toLL = p => tileXYToLngLat(p.x, p.y, z, tx, ty, extent);
  if (feat.type === 1) {
    const p = geom[0][0];
    if (!p) return null;
    return { pts: [toLL(p)], kind: "point" };
  }
  if (feat.type === 2) {
    // Sample up to 3 points across all lines: start, midpoint, end.
    const first = geom[0] && geom[0][0];
    const lastLine = geom[geom.length - 1];
    const last = lastLine && lastLine[lastLine.length - 1];
    const midLine = geom[Math.floor((geom.length - 1) / 2)];
    const mid = midLine && midLine[Math.floor((midLine.length - 1) / 2)];
    const pts = [];
    for (const p of [first, mid, last]) if (p) pts.push(toLL(p));
    return { pts, kind: "line" };
  }
  if (feat.type === 3) {
    const ring = geom[0];
    if (!ring || !ring.length) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of ring) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const c = toLL({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 });
    return { pts: [c], kind: "polygon" };
  }
  return null;
}

function roadLineAnchors(feat, layer, tx, ty, z) {
  const extent = layer.extent || 4096;
  let geom;
  try { geom = feat.loadGeometry(); } catch (_) { return []; }
  if (!geom || !geom.length) return [];
  const all = [];
  for (const line of geom) for (const p of line) all.push(p);
  if (!all.length) return [];
  const maxSamples = 12;
  const anchors = [];
  if (all.length <= maxSamples) {
    for (const p of all) anchors.push(tileXYToLngLat(p.x, p.y, z, tx, ty, extent));
  } else {
    for (let i = 0; i < maxSamples; i++) {
      const idx = Math.round((i * (all.length - 1)) / (maxSamples - 1));
      const p = all[idx];
      anchors.push(tileXYToLngLat(p.x, p.y, z, tx, ty, extent));
    }
  }
  return anchors;
}

function parseTile(bytes, z, tx, ty) {
  const vt = new VectorTile(new Pbf(bytes));
  const decoded = [];
  const layersToRead = ["place", "aerodrome_label", "park", "water_name", "transportation_name"];
  if (z >= 14) layersToRead.push("poi");

  for (const layerName of layersToRead) {
    const layer = vt.layers[layerName];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i++) {
      const feat = layer.feature(i);
      const type = feat.type;
      if (type !== 1 && type !== 2 && type !== 3) continue;
      const p = feat.properties || {};
      const names = extractNames(p);
      if (!names) continue;
      const cls = cleanStr(p.class).toLowerCase();
      const subclass = cleanStr(p.subclass).toLowerCase();
      const rank = Number(p.rank);

      if (layerName === "transportation_name") {
        if (type === 3) continue;
        if (z < 14 && type !== 1 && !ROAD_MAJOR_CLASSES.has(cls)) continue;
        let anchors;
        if (type === 1) {
          const pt = featurePoints(feat, layer, tx, ty, z);
          if (!pt || !pt.pts.length) continue;
          anchors = pt.pts;
        } else {
          anchors = roadLineAnchors(feat, layer, tx, ty, z);
          if (!anchors.length) continue;
        }
        decoded.push({
          l: layerName, raw: names.raw, en: names.en, latin: names.latin, intl: names.intl,
          ref: cleanStr(p.ref), cls, subclass, rank, anchors, z
        });
        continue;
      }

      const geomRes = featurePoints(feat, layer, tx, ty, z);
      if (!geomRes || !geomRes.pts.length) continue;
      const pts = geomRes.pts;
      const coord = geomRes.kind === "line" ? pts[Math.floor(pts.length / 2)] : pts[0];
      decoded.push({
        l: layerName, raw: names.raw, en: names.en, latin: names.latin, intl: names.intl,
        cls, subclass, rank, lat: coord[1], lng: coord[0], pts, z,
        iata: layerName === "aerodrome_label" ? cleanStr(p.iata) : "",
        icao: layerName === "aerodrome_label" ? cleanStr(p.icao) : ""
      });
    }
  }
  return decoded;
}

// -- Tile fetching -----------------------------------------------------------
function scheduleTileFetch(tpl, z, x, y) {
  const zz = Math.min(MAX_ZOOM, z);
  const key = tileKeyFor(tpl, zz, x, y);
  if (knownTiles.has(key)) return Promise.resolve(key);
  const existing = inFlightTiles.get(key);
  if (existing) return existing;
  const url = tpl.replace("{z}", String(zz)).replace("{x}", String(x)).replace("{y}", String(y));
  const p = (async () => {
    await acquireFetchSlot();
    let decoded = null;
    let ok = false;
    try {
      const res = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
      if (res && (res.status === 404 || res.status === 204)) {
        decoded = [];
        ok = true;
      } else if (res && res.ok) {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length === 0) {
          decoded = [];
          ok = true;
        } else {
          try {
            decoded = parseTile(buf, zz, x, y, tpl);
            ok = true;
          } catch (_) {
            decoded = null;
            ok = false;
          }
        }
      }
    } catch (_) {
      ok = false;
    } finally {
      releaseFetchSlot();
    }
    // Only successful (or explicitly empty) tiles are settled; failed fetches stay
    // retryable on the next warm/query/online cycle.
    if (ok) {
      try { ingestDecoded(decoded || []); } catch (_) { }
      lruSetTile(key, decoded || []);
      knownTiles.add(key);
    }
    onCenterProgress();
    return key;
  })();
  inFlightTiles.set(key, p);
  p.finally(() => { inFlightTiles.delete(key); });
  return p;
}

function gridTiles(center, z, radius) {
  const cx = lngToTileX(center[0], z), cy = latToTileY(center[1], z);
  const n = 1 << z;
  const inner = radius === 1, outer = radius === 2;
  const out = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      if (outer && Math.abs(dx) <= 1 && Math.abs(dy) <= 1) continue; // outer ring only
      if (!inner && !outer && (Math.abs(dx) > radius || Math.abs(dy) > radius)) continue;
      let x = cx + dx, y = cy + dy;
      if (x < 0 || x >= n || y < 0 || y >= n) continue;
      out.push({ z, x, y, key: `${z}/${x}/${y}` });
    }
  }
  return out;
}

function warmTileSpecs(center, tpl) {
  // Prioritize detailed local data: center z14 first, then its neighboring z14
  // tiles, then broad z11 context. This gets useful POI/road results on screen
  // without waiting behind nine lower-detail area tiles.
  const byCenter = z => {
    const cx = lngToTileX(center[0], z), cy = latToTileY(center[1], z);
    return gridTiles(center, z, 1).sort((a, b) => {
      const da = Math.max(Math.abs(a.x - cx), Math.abs(a.y - cy));
      const db = Math.max(Math.abs(b.x - cx), Math.abs(b.y - cy));
      return da - db || Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy);
    }).map(t => ({ ...t, key: tileKeyFor(tpl, t.z, t.x, t.y) }));
  };
  return [...byCenter(14), ...byCenter(11)];
}

function innerTileSpecs(center, tpl) {
  const specs = [];
  for (const t of gridTiles(center, 11, 1)) specs.push({ ...t, key: tileKeyFor(tpl, t.z, t.x, t.y) });
  for (const t of gridTiles(center, 14, 1)) specs.push({ ...t, key: tileKeyFor(tpl, t.z, t.x, t.y) });
  return specs;
}

function outerTileSpecs(center, tpl) {
  return gridTiles(center, 14, 2).map(t => ({ ...t, key: tileKeyFor(tpl, t.z, t.x, t.y) }));
}

function countInnerPending(center, tileJsonUrl) {
  const url = normalizeTileJsonUrl(tileJsonUrl);
  const st = templateStates.get(url);
  if (!st) return 1;
  if (st.status === "fail") return 1;
  if (st.status === "pending") return 1;
  const specs = innerTileSpecs(center, st.template);
  let pending = 0;
  for (const t of specs) if (!knownTiles.has(t.key)) pending++;
  return pending;
}

function warmCenterKey(center, tileJsonUrl) {
  const url = normalizeTileJsonUrl(tileJsonUrl);
  const cx = lngToTileX(center[0], 14), cy = latToTileY(center[1], 14);
  return `${url}|${cx}/${cy}`;
}

function startWarmCenter(center, tileJsonUrl) {
  const url = normalizeTileJsonUrl(tileJsonUrl);
  const ck = warmCenterKey(center, url);
  const running = warmInFlightCenters.get(ck);
  if (running) return running;
  const p = (async () => {
    warmingSessions++;
    emitStatus();
    try {
      let tpl = null;
      try { tpl = await ensureTemplate(url).promise; } catch (_) { tpl = null; }
      if (tpl) {
        const missing = warmTileSpecs(center, tpl).filter(t => !knownTiles.has(t.key));
        if (missing.length) await Promise.allSettled(missing.map(t => scheduleTileFetch(tpl, t.z, t.x, t.y)));
      }
    } finally {
      warmingSessions = Math.max(0, warmingSessions - 1);
    }
  })();
  warmInFlightCenters.set(ck, p);
  p.finally(() => {
    warmInFlightCenters.delete(ck);
    // Settle/expand any waiting query first so the app never sees a warming:false
    // status before its final results (which would flash an empty/no-match state).
    onCenterSettled();
    emitStatus();
  });
  return p;
}

function onCenterProgress() {
  const q = activeQuery;
  if (!q || q.phase !== "waiting-inner" || q.partialSent) return;
  const st = templateStates.get(normalizeTileJsonUrl(q.tileJsonUrl));
  if (!st || st.status !== "ok" || !st.template) return;
  const centerTile = gridTiles(q.center, 14, 0)[0];
  if (!centerTile || !knownTiles.has(tileKeyFor(st.template, 14, centerTile.x, centerTile.y))) return;
  q.partialSent = true;
  const ev = evaluateQuery(q);
  // Render the first center-tile matches immediately while adjacent tiles,
  // broader areas, and any needed expansion continue warming.
  emitResults(q, ev.results, true, false);
}

function onCenterSettled() {
  const q = activeQuery;
  if (!q || q.phase !== "waiting-inner") return;
  if (warmInFlightCenters.has(warmCenterKey(q.center, q.tileJsonUrl))) return;
  const st = templateStates.get(normalizeTileJsonUrl(q.tileJsonUrl));
  if (st && st.status === "pending") {
    // A pending template without a tracked warm should still resolve the query
    // once its fetch settles.
    if (st.promise && typeof st.promise.then === "function") {
      st.promise.then(() => { if (activeQuery === q && q.phase === "waiting-inner") onCenterSettled(); });
    }
    return;
  }
  if (st && st.status === "ok" && st.template) {
    const inflight = [];
    for (const t of innerTileSpecs(q.center, st.template)) {
      if (!knownTiles.has(t.key) && inFlightTiles.has(t.key)) inflight.push(inFlightTiles.get(t.key));
    }
    if (inflight.length) {
      Promise.allSettled(inflight).then(() => { Promise.resolve().then(() => onCenterSettled()); });
      return;
    }
  }
  // Wait for the Pune supplement fetch to settle before declaring the query done;
  // its finally callback re-enters onCenterSettled().
  if (supplementWaiting(q.center)) return;
  // Warm finished; any still-missing tiles failed and remain retryable on the
  // next warm/query/online cycle. Settle the query with what we have now.
  handleInnerReady(q);
}

function anyInnerZ14Known(center, tpl) {
  for (const t of gridTiles(center, 14, 1)) {
    if (knownTiles.has(tileKeyFor(tpl, t.z, t.x, t.y))) return true;
  }
  return false;
}

function outerHasUnknownSpecs(q) {
  const url = normalizeTileJsonUrl(q.tileJsonUrl);
  const st = templateStates.get(url);
  if (!st || st.status !== "ok") return false;
  for (const t of outerTileSpecs(q.center, st.template)) if (!knownTiles.has(t.key)) return true;
  return false;
}

function shouldExpand(q, ev) {
  if (q.text.trim().length < 2) return false;
  if (q.allowExpand === false) return false;
  if (ev.strongCount >= 4) return false;
  const st = templateStates.get(normalizeTileJsonUrl(q.tileJsonUrl));
  if (!st || st.status !== "ok" || !st.template) return false;
  // If every inner z14 tile failed (e.g. offline), don't fan out into 16 more
  // doomed outer-ring requests; retry inner tiles on the next query/online.
  if (!anyInnerZ14Known(q.center, st.template)) return false;
  return outerHasUnknownSpecs(q);
}

function finishQuery(q) {
  if (activeQuery !== q) return;
  const ev = evaluateQuery(q);
  q.phase = "done";
  q.expansionKey = null;
  activeExpansion = null;
  emitResults(q, ev.results, false, true);
  if (activeQuery === q) activeQuery = null;
}

function onExpansionDone(expKey, q) {
  if (activeQuery !== q || q.phase !== "expanding" || q.expansionKey !== expKey) {
    emitStatus();
    return;
  }
  finishQuery(q);
  emitStatus();
}

function startExpansion(q) {
  if (activeQuery !== q) return;
  const url = normalizeTileJsonUrl(q.tileJsonUrl);
  const st = templateStates.get(url);
  if (!st || st.status !== "ok" || !st.template) {
    finishQuery(q);
    return;
  }
  const tpl = st.template;
  const missing = outerTileSpecs(q.center, tpl).filter(t => !knownTiles.has(t.key));
  if (!missing.length) {
    finishQuery(q);
    return;
  }
  const cx = lngToTileX(q.center[0], 14), cy = latToTileY(q.center[1], 14);
  const expKey = `${tpl}|${cx}/${cy}`;
  q.phase = "expanding";
  q.expansionKey = expKey;
  const existing = expansionsInFlight.get(expKey);
  if (existing) {
    existing.finally(() => onExpansionDone(expKey, q));
    return;
  }
  activeExpansion = { key: expKey, reqId: q.reqId };
  expansionCount++;
  emitStatus();
  const p = (async () => {
    try {
      await Promise.allSettled(missing.map(t => scheduleTileFetch(tpl, 14, t.x, t.y)));
    } finally {
      expansionCount = Math.max(0, expansionCount - 1);
    }
  })();
  expansionsInFlight.set(expKey, p);
  p.finally(() => {
    expansionsInFlight.delete(expKey);
    onExpansionDone(expKey, q);
  });
}

function handleInnerReady(q) {
  if (activeQuery !== q) return;
  if (q.phase !== "waiting-inner") return;
  const ev = evaluateQuery(q);
  if (shouldExpand(q, ev)) {
    // Keep expanding=true from initial response; startExpansion announces status/final result.
    startExpansion(q);
  } else {
    q.phase = "done";
    emitResults(q, ev.results, false, true);
    if (activeQuery === q) activeQuery = null;
  }
}

// ---------------------------------------------------------------------------
// Ranking, reverse-context subtitles, result building
// ---------------------------------------------------------------------------
const LOCAL_PLACE_CLASSES = new Set(["suburb", "neighbourhood", "neighborhood", "quarter", "village", "hamlet"]);
const CITY_PLACE_CLASSES = new Set(["city", "town"]);
const CATEGORY_BONUS = {
  Airport: 120, Station: 85, "Ferry Terminal": 60, Hospital: 75, Clinic: 45, Dentist: 35,
  Pharmacy: 25, College: 65, University: 65, School: 30, Library: 35,
  Park: 65, Museum: 55, Landmark: 72, "Place of Worship": 38, Water: 40,
  Theatre: 30, Cinema: 30, Mall: 40, Market: 35, Supermarket: 30, Hotel: 25,
  "Bus Stop": 40, Stadium: 45, Zoo: 45, Playground: 25, Viewpoint: 38, Attraction: 38,
  Temple: 38, Mosque: 38, Church: 38, Monument: 50, Memorial: 42
};

function editDistanceAtMost1(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diffs = [];
    for (let i = 0; i < la; i++) if (a[i] !== b[i]) { diffs.push(i); if (diffs.length > 2) return false; }
    if (diffs.length <= 1) return true;
    return diffs.length === 2 && diffs[1] === diffs[0] + 1 && a[diffs[0]] === b[diffs[1]] && a[diffs[1]] === b[diffs[0]];
  }
  const short = la < lb ? a : b, long = la < lb ? b : a;
  let i = 0, j = 0, skipped = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) { i++; j++; }
    else { skipped++; if (skipped > 1) return false; j++; }
  }
  const rem = (short.length - i) + (long.length - j);
  return skipped + rem <= 1;
}

function tokenMatch(qTok, nTok) {
  if (nTok === qTok) return 3;
  if (nTok.startsWith(qTok)) return 2;
  if (nTok.includes(qTok)) return 1;
  if (qTok.length >= 4 && nTok.length >= 4 && Math.abs(qTok.length - nTok.length) <= 1 && editDistanceAtMost1(qTok, nTok)) return -1;
  return 0;
}

function scoreAlias(aliasNorm, qNorm, qTokens) {
  if (!aliasNorm) return 0;
  if (aliasNorm === qNorm) return 1000;
  let best = 0;
  if (aliasNorm.startsWith(qNorm)) best = 700;
  else if (aliasNorm.includes(qNorm)) best = 440;
  const aToks = aliasNorm.split(" ");
  const nq = qTokens.length, na = aToks.length;
  if (nq > na) return best;
  // Each query token must match a distinct name token (prefix/substring/fuzzy).
  const rec = (i, mask, allPrefix, anyFuzzy, acc) => {
    if (i === nq) {
      const tier = allPrefix ? 560 : (anyFuzzy ? 460 : 430);
      return tier > acc ? tier : acc;
    }
    const qt = qTokens[i];
    for (let j = 0; j < na; j++) {
      if (mask & (1 << j)) continue;
      const r = tokenMatch(qt, aToks[j]);
      if (r === 0) continue;
      acc = rec(i + 1, mask | (1 << j), allPrefix && r >= 2, anyFuzzy || r < 0, acc);
      if (acc >= 560) return acc;
    }
    return acc;
  };
  const tier = rec(0, 0, true, false, 0);
  if (tier > best) best = tier;
  return best;
}

function scoreAliases(aliases, qNorm, qTokens) {
  let best = 0;
  for (const al of aliases) {
    const s = scoreAlias(al, qNorm, qTokens);
    if (s > best) best = s;
    if (best >= 1000) break;
  }
  return best;
}

function distancePenalty(d) {
  return 90 * Math.log2(1 + Math.max(0, d) / 1500) + (Math.max(0, d) / 1000) * 1.2;
}

function entityBoost(ent) {
  let b = 0;
  if (UTILITY_CATEGORIES.has(ent.category)) b -= 350;
  else b += CATEGORY_BONUS[ent.category] || 0;
  if (ent.kind === "area") {
    switch (ent.cls) {
      case "city": b += 190; break;
      case "town": b += 140; break;
      case "suburb": b += 68; break;
      case "neighbourhood": case "neighborhood": b += 62; break;
      case "quarter": b += 58; break;
      case "village": b += 52; break;
      case "hamlet": b += 48; break;
      case "island": b += 40; break;
      default: b += 30; break;
    }
  }
  const r = ent.rank;
  if (r <= 1) b += 55;
  else if (r <= 3) b += 40;
  else if (r <= 8) b += 22;
  else if (r <= 15) b += 10;
  return b;
}

function roadBoost(road) {
  let b = ROAD_GROUP_BONUS[road.group] || 0;
  if (road.rank <= 4) b += 25;
  else if (road.rank <= 10) b += 12;
  if (road.group === "major" && (road.cls === "motorway" || road.cls === "trunk")) b += 15;
  return b;
}

function nearestEntityPoint(ent, refLng, refLat) {
  let bestLat = ent.lat, bestLng = ent.lng;
  let bestD = haversineM(refLng, refLat, ent.lng, ent.lat);
  if (Array.isArray(ent.pts) && ent.pts.length > 1) {
    for (const p of ent.pts) {
      if (!Array.isArray(p)) continue;
      const d = haversineM(refLng, refLat, p[0], p[1]);
      if (d < bestD) { bestD = d; bestLat = p[1]; bestLng = p[0]; }
    }
  }
  return { lat: bestLat, lng: bestLng, d: bestD };
}

function nearestRoadAnchor(road, refLng, refLat) {
  let best = road.anchors[0];
  let bestD = Infinity;
  for (const a of road.anchors) {
    const d = haversineM(refLng, refLat, a[0], a[1]);
    if (d < bestD) { bestD = d; best = a; }
  }
  return { lng: best[0], lat: best[1], d: bestD };
}

function recordNorm(rec) {
  return aliasVariants(rec.rawName)[0] || normalizeText(rec.rawName);
}

function chooseDisplayName(rec, qScript, emptyQuery) {
  const raw = rec.rawName || "", en = rec.en || "", latin = rec.latin || "";
  if (!emptyQuery && qScript) {
    if (qScript === "latin") {
      if (scriptOf(raw) === "latin" || !scriptOf(raw)) return raw;
      return en || latin || raw;
    }
    if (scriptOf(raw) === qScript) return raw;
    return en || latin || raw;
  }
  return en || latin || raw;
}

function pickArea(recNorm, displayName, lat, lng, qScript) {
  const dispNorm = normalizeText(displayName);
  let best = null, bestScore = Infinity;
  for (const p of places) {
    if (!p.cls) continue;
    const local = LOCAL_PLACE_CLASSES.has(p.cls);
    const city = CITY_PLACE_CLASSES.has(p.cls);
    if (!local && !city) continue;
    if (p.norm === recNorm || p.norm === dispNorm) continue;
    const d = haversineM(lng, lat, p.lng, p.lat);
    if (local ? d > AREA_LOCAL_RADIUS_M : d > AREA_CITY_RADIUS_M) continue;
    const adj = d - (local ? 400 : 0);
    if (adj < bestScore) { bestScore = adj; best = p; }
  }
  if (!best) return "";
  let nm;
  if (qScript && qScript !== "latin" && scriptOf(best.name) === qScript) nm = best.name;
  else nm = best.en || best.latin || best.name;
  nm = String(nm || "").replace(/\s+/g, " ").trim();
  if (!nm) return "";
  const nmNorm = normalizeText(nm);
  if (nmNorm === recNorm || nmNorm === dispNorm) return "";
  return nm;
}

function makeResult(kind, category, rec, lat, lng, distM, qScript, emptyQuery, normHint) {
  const name = chooseDisplayName(rec, qScript, emptyQuery);
  const norm = normHint || recordNorm(rec);
  const area = pickArea(norm, name, lat, lng, qScript);
  const distTxt = fm(distM);
  const subtitle = area ? `${category} · ${area} · ${distTxt}` : `${category} · ${distTxt}`;
  const out = { kind, category, name, subtitle, lat, lng, distanceM: Math.round(distM) };
  if (area) out.area = area;
  return out;
}

function notableForNearby(ent) {
  if (UTILITY_CATEGORIES.has(ent.category)) return false;
  if (ent.kind === "area") return true;
  if (NOTABLE_CATEGORIES.has(ent.category)) return true;
  return false;
}

function nearbyResults(refLng, refLat, qScript) {
  const cands = [];
  for (const ent of entities.values()) {
    if (!notableForNearby(ent)) continue;
    const near = nearestEntityPoint(ent, refLng, refLat);
    cands.push({ d: near.d, kind: ent.kind, category: ent.category, rec: ent, lat: near.lat, lng: near.lng });
  }
  for (const road of roadList) {
    if (road.group !== "major" && road.group !== "arterial") continue;
    const near = nearestRoadAnchor(road, refLng, refLat);
    cands.push({ d: near.d, kind: "road", category: "Road", rec: road, lat: near.lat, lng: near.lng });
  }
  cands.sort((a, b) => a.d - b.d);
  const out = [];
  for (const c of cands) {
    if (out.length >= NEARBY_TOP) break;
    out.push(makeResult(c.kind, c.category, c.rec, c.lat, c.lng, c.d, qScript, true, c.rec.key ? c.rec.key.split("|")[0] : undefined));
  }
  return out;
}

function evaluateQuery(q) {
  const refLng = q.userPos ? q.userPos[0] : q.center[0];
  const refLat = q.userPos ? q.userPos[1] : q.center[1];
  const qScript = queryScript(q.text);
  const trimmed = q.text.trim();
  if (!trimmed) return { results: nearbyResults(refLng, refLat, qScript), strongCount: 0 };

  const qNormRaw = aliasVariants(trimmed)[0] || normalizeText(trimmed);
  if (!qNormRaw) return { results: nearbyResults(refLng, refLat, qScript), strongCount: 0 };
  const rawTokens = qNormRaw.split(" ").filter(Boolean);
  const matchTokens = rawTokens.filter(t => !QUERY_FILLER.has(t));
  const qTokens = matchTokens.length ? matchTokens : rawTokens;
  const qNorm = qTokens.join(" ");
  if (!qTokens.length) return { results: nearbyResults(refLng, refLat, qScript), strongCount: 0 };

  const cands = [];
  let strongCount = 0;

  for (const ent of entities.values()) {
    const tier = scoreAliases(ent.aliases, qNorm, qTokens);
    if (!tier) continue;
    const near = nearestEntityPoint(ent, refLng, refLat);
    const util = UTILITY_CATEGORIES.has(ent.category);
    // Keep OSM's canonical records ahead of same-named supplement entries, but
    // allow genuine supplement-only matches (including fuzzy/typo matches) to
    // surface instead of zeroing them out by distance.
    const singleTokenRawExact = qTokens.length === 1 && normalizeText(ent.rawName) === qNorm;
    let supplementPenalty = 0;
    if (ent.supplementOnly) {
      // Keep OSM canonical records ahead of same-named supplement entries. A
      // supplement POI whose whole name is a single word equal to the query
      // gets extra penalty so a locality/area match is not shadowed (e.g. a
      // low-confidence hotel named "Hinjewadi" outranking the Hinjawadi area).
      supplementPenalty = tier >= 1000 ? (singleTokenRawExact ? 700 : 450) : 200;
    }
    const score = tier + entityBoost(ent) - supplementPenalty - distancePenalty(near.d);
    if (score <= 0) continue;
    const strongSupplement = !ent.supplementOnly || (tier === 1000 && !singleTokenRawExact);
    if (!util && tier >= 400 && strongSupplement) strongCount++;
    cands.push({
      score, tier, d: near.d, kind: ent.kind, category: ent.category, rec: ent,
      lat: near.lat, lng: near.lng, name: chooseDisplayName(ent, qScript, false), norm: recordNorm(ent)
    });
  }
  for (const road of roadList) {
    const tier = scoreAliases(road.aliases, qNorm, qTokens);
    if (!tier) continue;
    const near = nearestRoadAnchor(road, refLng, refLat);
    const score = tier + roadBoost(road) - distancePenalty(near.d);
    if (score <= 0) continue;
    if (tier >= 400) strongCount++;
    cands.push({
      score, tier, d: near.d, kind: "road", category: "Road", rec: road,
      lat: near.lat, lng: near.lng, name: chooseDisplayName(road, qScript, false), norm: road.key.split("|")[0]
    });
  }
  // If no canonical OSM POI/road matches, surface a matching area ahead of
  // same-named/partially-named supplement POIs (e.g. "Hinjewadi" -> area).
  let bestCanonicalNonArea = 0;
  for (const c of cands) {
    if (c.kind === "area") continue;
    const supp = c.rec && c.rec.supplementOnly;
    if (!supp && c.tier >= 400 && c.score > bestCanonicalNonArea) bestCanonicalNonArea = c.score;
  }
  if (bestCanonicalNonArea <= 0) {
    for (const c of cands) {
      if (c.kind === "area" && c.tier >= 400) c.score += 250;
    }
  }

  cands.sort((a, b) => (b.score - a.score) || (a.d - b.d) || a.name.localeCompare(b.name));
  const results = [];
  const seenOut = new Set();
  for (const c of cands) {
    if (results.length >= RESULT_TOP) break;
    const outKey = `${normalizeText(c.name)}|${c.category}|${Math.round(c.lat * 500)},${Math.round(c.lng * 500)}`;
    if (seenOut.has(outKey)) continue;
    seenOut.add(outKey);
    results.push(makeResult(c.kind, c.category, c.rec, c.lat, c.lng, c.d, qScript, false, c.norm));
  }
  return { results, strongCount };
}

// ---------------------------------------------------------------------------
// Worker message handling
// ---------------------------------------------------------------------------
let lastCenter = null;
let lastTileJsonUrl = DEFAULT_TILEJSON;

function indexStats() {
  return {
    tiles: knownTiles.size,
    cachedTiles: tileCache.size,
    entries: entities.size + roadList.length,
    places: places.length,
    seeds: seedCount,
    supplement: supplementCount,
    warming: warmingSessions > 0,
    expanding: expansionCount > 0
  };
}

function post(msg) {
  try { self.postMessage(msg); } catch (_) { }
}

function emitStatus() {
  post({ type: "status", warming: warmingSessions > 0, expanding: expansionCount > 0, indexStats: indexStats() });
}

function emitResults(q, results, expanding, exhausted, extra) {
  const msg = {
    type: "results", reqId: q.reqId, results: Array.isArray(results) ? results : [],
    expanding: !!expanding, exhausted: !!exhausted, indexStats: indexStats()
  };
  if (extra && typeof extra === "object") Object.assign(msg, extra);
  post(msg);
}

function parseCenter(c) {
  if (!validPair(c)) return null;
  return [c[0], c[1]];
}

function parseUserPos(c) {
  if (!validPair(c)) return null;
  return [c[0], c[1]];
}

function handleWarm(msg) {
  const center = parseCenter(msg.center) || lastCenter;
  if (!center) return;
  if (msg.seedFeatures !== undefined) ingestSeeds(msg.seedFeatures);
  let url = lastTileJsonUrl;
  if (typeof msg.tileJsonUrl === "string" && msg.tileJsonUrl.trim()) {
    url = normalizeTileJsonUrl(msg.tileJsonUrl);
    lastTileJsonUrl = url;
  }
  // A fresh warm (e.g. picker reopened) retries a previously failed TileJSON resolution.
  const tplState = templateStates.get(url);
  if (tplState && tplState.status === "fail") templateStates.delete(url);
  lastCenter = center;
  startWarmCenter(center, url);
  maybeStartSupplement(center);
  // Always announce warming, even when joining an already-running warm, so the
  // app's spinner state is accurate right after reopen.
  emitStatus();
}

function coordsResult(m, ref) {
  const latTxt = m.lat.toFixed(4), lngTxt = m.lng.toFixed(4);
  const out = {
    kind: "coords", category: "Coordinates", name: "Pinned coordinates",
    lat: m.lat, lng: m.lng
  };
  if (ref) {
    const d = haversineM(ref[0], ref[1], m.lng, m.lat);
    out.subtitle = `${latTxt}, ${lngTxt} · ${fm(d)}`;
    out.distanceM = Math.round(d);
  } else {
    out.subtitle = `${latTxt}, ${lngTxt}`;
  }
  return out;
}

function handleQuery(msg) {
  const reqId = msg.reqId;
  if (reqId === undefined || reqId === null) return;
  const text = typeof msg.text === "string" ? msg.text : "";
  let center = parseCenter(msg.center);
  if (typeof msg.tileJsonUrl === "string" && msg.tileJsonUrl.trim()) {
    lastTileJsonUrl = normalizeTileJsonUrl(msg.tileJsonUrl);
  }
  if (msg.seedFeatures !== undefined) ingestSeeds(msg.seedFeatures);
  if (center) lastCenter = center; else center = lastCenter;

  // Local parser first: zero network for coords and short links.
  const local = parseLocalCoords(text);
  if (local && local.kind === "coords") {
    activeQuery = null;
    const ref = parseUserPos(msg.userPos) || center;
    const q = { reqId };
    emitResults(q, [coordsResult(local, ref)], false, true);
    return;
  }
  if (isShortMapLink(text)) {
    activeQuery = null;
    const q = { reqId };
    emitResults(q, [], false, true, { shortLinkHint: true });
    return;
  }
  if (local && (local.kind === "invalid-coords" || local.kind === "unparsed-map-url")) {
    activeQuery = null;
    const q = { reqId };
    emitResults(q, [], false, true);
    return;
  }
  if (!center) {
    activeQuery = null;
    const q = { reqId };
    emitResults(q, [], false, true);
    return;
  }

  // A new query retries a previously failed TileJSON resolution instead of
  // returning terminal empty results forever.
  const failedTpl = templateStates.get(lastTileJsonUrl);
  if (failedTpl && failedTpl.status === "fail") templateStates.delete(lastTileJsonUrl);

  const q = {
    reqId, text, center,
    userPos: parseUserPos(msg.userPos),
    allowExpand: msg.allowExpand !== false,
    tileJsonUrl: lastTileJsonUrl,
    phase: "init", expansionKey: null
  };
  activeQuery = q;
  maybeStartSupplement(center);
  const ev = evaluateQuery(q);
  const innerPending = countInnerPending(center, q.tileJsonUrl);

  if (innerPending > 0 || supplementWaiting(center)) {
    q.phase = "waiting-inner";
    // Report pending for ALL queries while inner tiles or the Pune supplement
    // are still loading so the UI never flashes an empty/no-match state before
    // warm settles; re-emit for the same reqId once done.
    emitResults(q, ev.results, true, false);
    if (innerPending > 0) startWarmCenter(center, q.tileJsonUrl);
    emitStatus();
    return;
  }
  if (shouldExpand(q, ev)) {
    emitResults(q, ev.results, true, false);
    startExpansion(q);
  } else {
    q.phase = "done";
    emitResults(q, ev.results, false, true);
    if (activeQuery === q) activeQuery = null;
  }
}

function handleMessage(data) {
  if (!data || typeof data !== "object") return;
  if (data.type === "warm") {
    try { handleWarm(data); } catch (_) { emitStatus(); }
  } else if (data.type === "query") {
    try {
      handleQuery(data);
    } catch (_) {
      if (data.reqId !== undefined && data.reqId !== null) {
        activeQuery = null;
        try { emitResults({ reqId: data.reqId }, [], false, true); } catch (_) { }
      }
    }
  }
}

self.onmessage = function (ev) {
  handleMessage(ev && ev.data);
};

// Optional read-only hooks for the Node verification harness (inactive in browsers/production).
if (typeof globalThis !== "undefined" && globalThis.__DRIFT_SEARCH_TEST__ && typeof globalThis.__DRIFT_SEARCH_TEST__ === "object") {
  globalThis.__DRIFT_SEARCH_TEST__.api = {
    roads: () => roadList.map(r => ({
      name: r.rawName, en: r.en, group: r.group, key: r.key, rank: r.rank,
      anchors: r.anchors.map(a => [a[0], a[1]])
    })),
    entities: () => [...entities.values()].map(e => ({
      name: e.rawName, en: e.en, kind: e.kind, category: e.category, cls: e.cls,
      lat: e.lat, lng: e.lng, rank: e.rank, detail: e.detail
    })),
    places: () => places.map(p => ({ name: p.name, en: p.en, cls: p.cls, lat: p.lat, lng: p.lng })),
    stats: () => indexStats(),
    parseLocalCoords, normalizeText, aliasVariants, tokenMatch, scoreAlias, evaluateQuery
  };
}
