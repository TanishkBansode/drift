// Drift client-side walking road router (Web Worker, zero external routing APIs).
// Fetches standard OpenFreeMap OpenMapTiles vector tiles (z14) — the same basemap
// tiles MapLibre already loads — decodes only the `transportation` layer via
// BSD-3-Clause `pbf` + `@mapbox/vector-tile`, and runs A* with segment snapping.
import Pbf from "https://cdn.jsdelivr.net/npm/pbf@4.0.1/+esm";
import { VectorTile } from "https://cdn.jsdelivr.net/npm/@mapbox/vector-tile@2.0.3/+esm";

const ZOOM = 14;
const MAX_TILES = 25;
const MAX_CACHE_TILES = 40;
const MAX_SNAP_M = 180;
const MAX_EXPANSIONS = 25000;
const BORDER_MARGIN = 3; // tile units from 0 or extent
const BORDER_STITCH_M = 4.5;
const SIMPLIFY_EPS_M = 1.8;
const FETCH_TIMEOUT_MS = 6000;
const TILEJSON_TIMEOUT_MS = 8000;
const DEFAULT_TILEJSON = "https://tiles.openfreemap.org/planet";

const CLASS_WEIGHT = Object.freeze({
  footway: 1.0,
  path: 1.0,
  pedestrian: 1.0,
  steps: 1.0,
  living_street: 1.0,
  residential: 1.05,
  service: 1.05,
  unclassified: 1.05,
  minor: 1.05,
  track: 1.05,
  tertiary: 1.15,
  secondary: 1.15,
  primary: 1.35,
  trunk: 1.35
});

const tileTemplateCache = new Map(); // tileJsonUrl -> string template
const tileCache = new Map(); // `${template}|${z}/${x}/${y}` -> parsed segment array
const inFlightTiles = new Map(); // key -> Promise<parsed>

const DEG2RAD = Math.PI / 180;
const EARTH_R = 6371008.8;

function haversineM(aLng, aLat, bLng, bLat) {
  const dLat = (bLat - aLat) * DEG2RAD;
  const dLng = (bLng - aLng) * DEG2RAD;
  const s1 = Math.sin(dLat * 0.5);
  const s2 = Math.sin(dLng * 0.5);
  const h = s1 * s1 + Math.cos(aLat * DEG2RAD) * Math.cos(bLat * DEG2RAD) * s2 * s2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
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

function isEdgeCoord(x, y, extent) {
  return x <= BORDER_MARGIN || x >= extent - BORDER_MARGIN || y <= BORDER_MARGIN || y >= extent - BORDER_MARGIN;
}

// Liang-Barsky clip of segment (x0,y0)-(x1,y1) to [0, extent] x [0, extent].
function clipSegment(x0, y0, x1, y1, extent) {
  let t0 = 0, t1 = 1;
  const dx = x1 - x0, dy = y1 - y0;
  const p = [-dx, dx, -dy, dy];
  const q = [x0, extent - x0, y0, extent - y0];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}

function nodeKey(lng, lat, isEdge) {
  const scale = isEdge ? 4e4 : 1e5;
  return `${Math.round(lng * scale)},${Math.round(lat * scale)}${isEdge ? "e" : ""}`;
}

async function fetchWithTimeout(url, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: ac.signal, cache: "default" });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveTileTemplate(tileJsonUrl) {
  const key = tileJsonUrl || DEFAULT_TILEJSON;
  if (tileTemplateCache.has(key)) return tileTemplateCache.get(key);
  const res = await fetchWithTimeout(key, TILEJSON_TIMEOUT_MS);
  if (!res.ok) throw new Error(`TileJSON HTTP ${res.status}`);
  const data = await res.json();
  const tpl = Array.isArray(data?.tiles) ? data.tiles.find(t => typeof t === "string" && t.includes("{z}")) : null;
  if (!tpl) throw new Error("No tile URL template in TileJSON");
  tileTemplateCache.set(key, tpl);
  return tpl;
}

function parseTile(bytes, tx, ty) {
  const vt = new VectorTile(new Pbf(bytes));
  const layer = vt.layers.transportation;
  if (!layer) return [];
  const extent = layer.extent || 4096;
  const segs = [];

  for (let i = 0; i < layer.length; i++) {
    const feat = layer.feature(i);
    if (feat.type !== 2) continue; // LineString only (skip pedestrian polygons)
    const props = feat.properties || {};
    const cls = props.class;
    const weight = CLASS_WEIGHT[cls];
    if (weight === undefined) continue;
    if (props.foot === "no") continue;
    if (props.ramp === 1 && cls === "motorway") continue;
    const lines = feat.loadGeometry();
    for (let li = 0; li < lines.length; li++) {
      const pts = lines[li];
      for (let pi = 0; pi < pts.length - 1; pi++) {
        const p0 = pts[pi], p1 = pts[pi + 1];
        const clipped = clipSegment(p0.x, p0.y, p1.x, p1.y, extent);
        if (!clipped) continue;
        const [cx0, cy0, cx1, cy1] = clipped;
        if (Math.hypot(cx1 - cx0, cy1 - cy0) < 0.01) continue;
        const [aLng, aLat] = tileXYToLngLat(cx0, cy0, ZOOM, tx, ty, extent);
        const [bLng, bLat] = tileXYToLngLat(cx1, cy1, ZOOM, tx, ty, extent);
        const d = haversineM(aLng, aLat, bLng, bLat);
        if (d < 0.2) continue;
        const ae = isEdgeCoord(cx0, cy0, extent);
        const be = isEdgeCoord(cx1, cy1, extent);
        segs.push({ aLng, aLat, bLng, bLat, ae, be, w: weight, d });
      }
    }
  }
  return segs;
}

function lruGet(key) {
  const val = tileCache.get(key);
  if (val === undefined) return undefined;
  tileCache.delete(key);
  tileCache.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (tileCache.has(key)) tileCache.delete(key);
  tileCache.set(key, val);
  while (tileCache.size > MAX_CACHE_TILES) {
    const oldest = tileCache.keys().next().value;
    tileCache.delete(oldest);
  }
}

async function loadTile(template, tx, ty) {
  const key = `${template}|${ZOOM}/${tx}/${ty}`;
  const hit = lruGet(key);
  if (hit !== undefined) return hit;
  const inflight = inFlightTiles.get(key);
  if (inflight) return inflight;

  const url = template
    .replace("{z}", String(ZOOM))
    .replace("{x}", String(tx))
    .replace("{y}", String(ty));

  const promise = (async () => {
    const res = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
    if (res.status === 404 || res.status === 204) {
      lruSet(key, []);
      return [];
    }
    if (!res.ok) throw new Error(`Tile HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const segs = parseTile(bytes, tx, ty);
    lruSet(key, segs);
    return segs;
  })();

  inFlightTiles.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlightTiles.delete(key);
  }
}

// Binary min-heap for A* open set.
class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(node, f) {
    const items = this.items;
    items.push({ node, f });
    let i = items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (items[p].f <= items[i].f) break;
      const tmp = items[p]; items[p] = items[i]; items[i] = tmp;
      i = p;
    }
  }
  pop() {
    const items = this.items;
    if (!items.length) return null;
    const top = items[0];
    const last = items.pop();
    if (items.length) {
      items[0] = last;
      let i = 0;
      const n = items.length;
      while (true) {
        let s = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && items[l].f < items[s].f) s = l;
        if (r < n && items[r].f < items[s].f) s = r;
        if (s === i) break;
        const tmp = items[s]; items[s] = items[i]; items[i] = tmp;
        i = s;
      }
    }
    return top;
  }
}

function closestPointOnSegment(pLng, pLat, aLng, aLat, bLng, bLat, cosLat) {
  const kx = 111320 * cosLat;
  const ky = 110540;
  const ax = (aLng - pLng) * kx, ay = (aLat - pLat) * ky;
  const bx = (bLng - pLng) * kx, by = (bLat - pLat) * ky;
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
  const px = ax + t * dx, py = ay + t * dy;
  const dist = Math.hypot(px, py);
  const lng = aLng + t * (bLng - aLng);
  const lat = aLat + t * (bLat - aLat);
  return { lng, lat, dist, t };
}

function dpSimplify(coords, epsM) {
  if (coords.length <= 2) return coords;
  const midLat = coords[0][1];
  const cosLat = Math.cos(midLat * DEG2RAD);
  const kx = 111320 * cosLat, ky = 110540;
  const keep = new Uint8Array(coords.length);
  keep[0] = 1;
  keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    const ax = coords[s][0] * kx, ay = coords[s][1] * ky;
    const bx = coords[e][0] * kx, by = coords[e][1] * ky;
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    for (let i = s + 1; i < e; i++) {
      const px = coords[i][0] * kx - ax, py = coords[i][1] * ky - ay;
      const d = lenSq > 1e-9 ? Math.abs(px * dy - py * dx) / Math.sqrt(lenSq) : Math.hypot(px, py);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (idx > 0 && maxD > epsM) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out = [];
  for (let i = 0; i < coords.length; i++) if (keep[i]) out.push(coords[i]);
  return out;
}

function routeAcrossSegments(tileEntries, from, to) {
  // Build merged graph with integer node IDs
  const keyToId = new Map();
  const nodeLng = [];
  const nodeLat = [];
  const adj = [];
  const borderNodes = []; // { id, tileIdx }

  function getOrCreateNode(lng, lat, isEdge, tileIdx) {
    const key = nodeKey(lng, lat, isEdge);
    let id = keyToId.get(key);
    if (id === undefined) {
      id = nodeLng.length;
      keyToId.set(key, id);
      nodeLng.push(lng);
      nodeLat.push(lat);
      adj.push([]);
      if (isEdge) borderNodes.push({ id, tileIdx });
    }
    return id;
  }

  function addEdge(u, v, dist, weight) {
    if (u === v) return;
    const cost = dist * weight;
    adj[u].push({ to: v, d: dist, c: cost });
    adj[v].push({ to: u, d: dist, c: cost });
  }

  const allSegs = [];
  for (let ti = 0; ti < tileEntries.length; ti++) {
    const segs = tileEntries[ti];
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si];
      const u = getOrCreateNode(s.aLng, s.aLat, s.ae, ti);
      const v = getOrCreateNode(s.bLng, s.bLat, s.be, ti);
      addEdge(u, v, s.d, s.w);
      allSegs.push({ s, u, v });
    }
  }

  if (!allSegs.length) return { ok: false };

  // Stitch tile-border vertices from different tiles that landed on opposite sides
  // of a rounding boundary (within BORDER_STITCH_M).
  if (borderNodes.length > 1) {
    const cell = 0.00005; // ~5.5 m spatial hash cell
    const grid = new Map();
    for (let i = 0; i < borderNodes.length; i++) {
      const bn = borderNodes[i];
      const gx = Math.floor(nodeLng[bn.id] / cell);
      const gy = Math.floor(nodeLat[bn.id] / cell);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const gk = `${gx + dx},${gy + dy}`;
          const bucket = grid.get(gk);
          if (!bucket) continue;
          for (let j = 0; j < bucket.length; j++) {
            const other = bucket[j];
            if (other.tileIdx === bn.tileIdx) continue;
            const d = haversineM(nodeLng[bn.id], nodeLat[bn.id], nodeLng[other.id], nodeLat[other.id]);
            if (d <= BORDER_STITCH_M) {
              addEdge(bn.id, other.id, Math.max(0.1, d), 1.0);
            }
          }
        }
      }
      const ownKey = `${gx},${gy}`;
      let own = grid.get(ownKey);
      if (!own) { own = []; grid.set(ownKey, own); }
      own.push(bn);
    }
  }

  // Compute connected components so snapping never gets trapped on a tiny
  // isolated footpath/service stub when a real connected road is nearby.
  const nBase = nodeLng.length;
  const comp = new Int32Array(nBase);
  comp.fill(-1);
  const compSize = [];
  const bfs = [];
  for (let i = 0; i < nBase; i++) {
    if (comp[i] !== -1) continue;
    const cid = compSize.length;
    let sz = 0;
    comp[i] = cid;
    bfs.push(i);
    while (bfs.length) {
      const cur = bfs.pop();
      sz++;
      const edges = adj[cur];
      for (let ei = 0; ei < edges.length; ei++) {
        const nxt = edges[ei].to;
        if (comp[nxt] === -1) { comp[nxt] = cid; bfs.push(nxt); }
      }
    }
    compSize.push(sz);
  }

  // Snap `from` and `to` to the closest pair of walkable road segments within
  // MAX_SNAP_M that share a connected component (preferring nearby segments).
  const midLat = (from[1] + to[1]) * 0.5;
  const cosLat = Math.cos(midLat * DEG2RAD);
  const fromCands = [];
  const toCands = [];
  for (let i = 0; i < allSegs.length; i++) {
    const rec = allSegs[i];
    const s = rec.s;
    const cf = closestPointOnSegment(from[0], from[1], s.aLng, s.aLat, s.bLng, s.bLat, cosLat);
    if (cf.dist <= MAX_SNAP_M) fromCands.push({ ...cf, rec, idx: i, cid: comp[rec.u] });
    const ct = closestPointOnSegment(to[0], to[1], s.aLng, s.aLat, s.bLng, s.bLat, cosLat);
    if (ct.dist <= MAX_SNAP_M) toCands.push({ ...ct, rec, idx: i, cid: comp[rec.u] });
  }
  if (!fromCands.length || !toCands.length) return { ok: false };

  fromCands.sort((a, b) => a.dist - b.dist);
  toCands.sort((a, b) => a.dist - b.dist);

  // Best (closest) segment per connected component
  const bestFromByComp = new Map();
  for (let i = 0; i < fromCands.length; i++) {
    const c = fromCands[i];
    if (!bestFromByComp.has(c.cid)) bestFromByComp.set(c.cid, c);
  }
  const bestToByComp = new Map();
  for (let i = 0; i < toCands.length; i++) {
    const c = toCands[i];
    if (!bestToByComp.has(c.cid)) bestToByComp.set(c.cid, c);
  }

  let bestFrom = null, bestTo = null, bestScore = Infinity;
  for (const [cid, fc] of bestFromByComp) {
    const tc = bestToByComp.get(cid);
    if (!tc) continue;
    // Small tie-break against tiny loops if both are within a few metres
    const score = fc.dist + tc.dist + (compSize[cid] < 20 ? 30 : 0);
    if (score < bestScore) {
      bestScore = score;
      bestFrom = fc;
      bestTo = tc;
    }
  }
  if (!bestFrom || !bestTo) return { ok: false };

  // Add temporary virtual nodes splitting the snapped segments.
  const startId = nodeLng.length;
  nodeLng.push(bestFrom.lng);
  nodeLat.push(bestFrom.lat);
  adj.push([]);
  {
    const { s, u, v } = bestFrom.rec;
    addEdge(startId, u, haversineM(bestFrom.lng, bestFrom.lat, nodeLng[u], nodeLat[u]), s.w);
    addEdge(startId, v, haversineM(bestFrom.lng, bestFrom.lat, nodeLng[v], nodeLat[v]), s.w);
  }

  const goalId = nodeLng.length;
  nodeLng.push(bestTo.lng);
  nodeLat.push(bestTo.lat);
  adj.push([]);
  {
    const { s, u, v } = bestTo.rec;
    addEdge(goalId, u, haversineM(bestTo.lng, bestTo.lat, nodeLng[u], nodeLat[u]), s.w);
    addEdge(goalId, v, haversineM(bestTo.lng, bestTo.lat, nodeLng[v], nodeLat[v]), s.w);
  }

  if (bestFrom.idx === bestTo.idx) {
    addEdge(startId, goalId, haversineM(bestFrom.lng, bestFrom.lat, bestTo.lng, bestTo.lat), bestFrom.rec.s.w);
  }

  // A* search with admissible haversine heuristic.
  const nNodes = nodeLng.length;
  const gScore = new Float64Array(nNodes);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(nNodes);
  cameFrom.fill(-1);
  const closed = new Uint8Array(nNodes);

  gScore[startId] = 0;
  const open = new MinHeap();
  const goalLng = nodeLng[goalId], goalLat = nodeLat[goalId];
  open.push(startId, haversineM(nodeLng[startId], nodeLat[startId], goalLng, goalLat));

  let expansions = 0;
  let found = false;
  while (open.size && expansions < MAX_EXPANSIONS) {
    const cur = open.pop().node;
    if (closed[cur]) continue;
    if (cur === goalId) { found = true; break; }
    closed[cur] = 1;
    expansions++;

    const edges = adj[cur];
    const baseG = gScore[cur];
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (closed[e.to]) continue;
      const ng = baseG + e.c;
      if (ng < gScore[e.to]) {
        gScore[e.to] = ng;
        cameFrom[e.to] = cur;
        const h = haversineM(nodeLng[e.to], nodeLat[e.to], goalLng, goalLat);
        open.push(e.to, ng + h);
      }
    }
  }

  if (!found) return { ok: false };

  // Reconstruct polyline and compute exact unweighted road distance.
  const rawCoords = [];
  let distanceM = 0;
  let cur = goalId;
  let prev = -1;
  while (cur !== -1) {
    rawCoords.push([nodeLng[cur], nodeLat[cur]]);
    if (prev !== -1) {
      distanceM += haversineM(nodeLng[cur], nodeLat[cur], nodeLng[prev], nodeLat[prev]);
    }
    prev = cur;
    cur = cameFrom[cur];
  }
  rawCoords.reverse();

  // Include off-road connector segments so reported distance is never less than straight-line.
  const connFromM = haversineM(from[0], from[1], bestFrom.lng, bestFrom.lat);
  const connToM = haversineM(bestTo.lng, bestTo.lat, to[0], to[1]);
  const totalDistanceM = connFromM + distanceM + connToM;

  const coords = dpSimplify(rawCoords, SIMPLIFY_EPS_M);
  return {
    ok: true,
    coords,
    distanceM: totalDistanceM,
    snappedFrom: [bestFrom.lng, bestFrom.lat],
    snappedTo: [bestTo.lng, bestTo.lat]
  };
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const { reqId, from, to, tileJsonUrl } = msg;
  if (!Array.isArray(from) || !Array.isArray(to) || from.length < 2 || to.length < 2) {
    self.postMessage({ reqId, ok: false });
    return;
  }
  try {
    const minLng = Math.min(from[0], to[0]);
    const maxLng = Math.max(from[0], to[0]);
    const minLat = Math.min(from[1], to[1]);
    const maxLat = Math.max(from[1], to[1]);

    const n = 1 << ZOOM;
    const x0 = Math.max(0, lngToTileX(minLng, ZOOM) - 1);
    const x1 = Math.min(n - 1, lngToTileX(maxLng, ZOOM) + 1);
    const y0 = Math.max(0, latToTileY(maxLat, ZOOM) - 1); // higher lat = smaller tile Y
    const y1 = Math.min(n - 1, latToTileY(minLat, ZOOM) + 1);

    const tileCount = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (tileCount > MAX_TILES) {
      self.postMessage({ reqId, ok: false });
      return;
    }

    const template = await resolveTileTemplate(tileJsonUrl);
    const coordsList = [];
    for (let tx = x0; tx <= x1; tx++) {
      for (let ty = y0; ty <= y1; ty++) {
        coordsList.push([tx, ty]);
      }
    }

    const settled = await Promise.allSettled(coordsList.map(([tx, ty]) => loadTile(template, tx, ty)));
    const tileEntries = [];
    let anyLoaded = false;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        anyLoaded = true;
        tileEntries.push(s.value);
      }
    }
    if (!anyLoaded) {
      self.postMessage({ reqId, ok: false });
      return;
    }

    const result = routeAcrossSegments(tileEntries, from, to);
    self.postMessage({ reqId, ...result });
  } catch (_) {
    self.postMessage({ reqId, ok: false });
  }
};
