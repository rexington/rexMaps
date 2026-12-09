import type { LngLat } from "./geo";

/**
 * "Query features" — same idea as OpenStreetMap.org's own right-click menu
 * item: click a spot, see whatever OSM data is there. Backed by the free
 * public Overpass API (no key, CORS `*`, generous public etiquette limits —
 * ~10k req/day, well beyond anything a single click-driven UI produces) —
 * see docs/LAYERS.md. One request per click, a real server-side timeout, no
 * polling: the same politeness posture already used for Nominatim/BRouter.
 *
 * Two different questions, one request: "what encloses this point" (a
 * national forest, a wilderness area, a county — anything you're standing
 * *inside*) needs Overpass's `is_in` area query, since a small-radius
 * proximity search only matches geometry that passes near the point, not a
 * polygon whose *interior* covers it (verified live: an "around" query at a
 * point deep inside Rocky Mountain National Park returns nothing, while
 * `is_in` correctly returns the park and the wilderness area within it).
 * "What's right here" (a trail, a peak, a POI) is the small-radius query
 * this already had. Both run in the same Overpass script.
 */
export interface OsmElement {
  type: "node" | "way" | "relation" | "area";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export interface OsmQueryResult {
  /** Areas whose interior contains the point — parks, forests, wilderness,
   * admin boundaries — sorted protected/reserve areas first, then
   * administrative by most-to-least local, then everything else. */
  areas: OsmElement[];
  /** Tagged elements within a small radius of the point, closest first. */
  nearby: OsmElement[];
}

// A click-scale radius for "nearby", not a viewport-scale one. Most nodes
// within it are untagged way/relation geometry (building outline vertices
// etc.), so the raw cap has to be well above the number of *tagged*
// features actually wanted back.
const RADIUS_M = 25;
const RAW_CAP = 200;

// Some enclosing areas (countries, states, timezones) carry hundreds of
// tags — every language's translated name, mostly — that would flood a
// popup meant to answer "what forest is this." Shown in this order when
// present; everything else is dropped, not shown as raw overflow.
const INTERESTING_TAGS = [
  "name",
  "protection_title",
  "protected_area",
  "boundary",
  "leisure",
  "admin_level",
  "place",
  "operator",
  "website",
  "wikipedia",
  "highway",
  "natural",
  "landuse",
  "amenity",
  "shop",
  "tourism",
  "surface",
  "ele",
];

export function curatedTags(tags: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tags) return out;
  for (const k of INTERESTING_TAGS) if (tags[k] !== undefined) out[k] = tags[k];
  return out;
}

/** True if there's anything worth showing at all — an unnamed building
 * whose only tag is e.g. `building=retail` (common, and "building" isn't
 * curated — a bare building type rarely means anything on its own) would
 * otherwise show a heading pulled from that tag's *value* with an empty,
 * confusingly-contradictory "No attributes" table underneath it. */
function hasCuratedTags(e: OsmElement): boolean {
  return Object.keys(curatedTags(e.tags)).length > 0;
}

function distanceM(pt: LngLat, e: OsmElement): number {
  const elat = e.lat ?? e.center?.lat;
  const elon = e.lon ?? e.center?.lon;
  if (elat === undefined || elon === undefined) return Infinity;
  const [lng, lat] = pt;
  const dLat = (elat - lat) * 111_320;
  const dLng = (elon - lng) * 111_320 * Math.cos((lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

/** Protected/nature areas first (what "query features" is mainly for here),
 * then administrative boundaries county→state→country (higher admin_level
 * = more local), then whatever's left (timezones, informal regions). */
function areaSortKey(e: OsmElement): [number, number] {
  const t = e.tags ?? {};
  if (t.boundary === "protected_area" || t.leisure === "nature_reserve") return [0, 0];
  if (t.boundary === "administrative") return [1, -(Number(t.admin_level) || 0)];
  return [2, 0];
}

/**
 * Public Overpass instances, tried in order. The main instance has been
 * failing for weeks at a time (502s under load, and a "your queries are
 * banned" error some clients get with HTTP 200), so a second instance is
 * tried on any failure. maps.mail.ru is listed as a public instance on the
 * OSM wiki, has no key, sends CORS `*`, and keeps the areas database that
 * `is_in` needs. overpass.private.coffee and overpass.kumi.systems were
 * also tested on 2026-12-09 and returned database errors, so they are not
 * listed. One request per click still applies: the backup is only asked
 * when the main instance has already failed.
 */
// Per-instance time limits. The main instance gets 20s: above the query's
// own [timeout:15] so Overpass can report its own timeout, but short enough
// that a hung main instance still leaves time for the backup. The backup
// gets 45s because it is slow, not broken: measured 2026-12-09, it took
// ~27s to send the first byte of a correct answer for this exact query.
const OVERPASS_ENDPOINTS = [
  { url: "https://overpass-api.de/api/interpreter", timeoutMs: 20_000 },
  { url: "https://maps.mail.ru/osm/tools/overpass/api/interpreter", timeoutMs: 45_000 },
];

/** One instance. Throws on anything that isn't a usable result: a bad HTTP
 * status, a body that isn't JSON (some instances send an HTML error page),
 * a JSON `error` (the ban message), or a `remark` with no elements
 * (Overpass's way of reporting a runtime error or timeout under HTTP 200). */
async function fetchOverpass(
  endpoint: string,
  timeoutMs: number,
  ql: string,
  signal?: AbortSignal,
): Promise<OsmElement[]> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(`${endpoint}?data=${encodeURIComponent(ql)}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`Overpass HTTP ${res.status} from ${endpoint}`);
  let data: { elements?: OsmElement[]; error?: string; remark?: string };
  try {
    data = await res.json();
  } catch {
    throw new Error(`Overpass returned non-JSON from ${endpoint}`);
  }
  if (data.error) throw new Error(`Overpass error from ${endpoint}: ${data.error}`);
  if (!Array.isArray(data.elements)) throw new Error(`Overpass returned no elements from ${endpoint}`);
  if (data.remark && data.elements.length === 0) {
    throw new Error(`Overpass remark from ${endpoint}: ${data.remark}`);
  }
  return data.elements;
}

/** `onBackup` runs when the main instance has failed and the slower backup
 * is about to be asked, so the UI can say why the wait is long. Aborting
 * `signal` (e.g. the popup was closed) stops the query and skips the
 * backup. */
export async function queryOsmFeatures(
  pt: LngLat,
  signal?: AbortSignal,
  onBackup?: () => void,
): Promise<OsmQueryResult> {
  const [lng, lat] = pt;
  // Every statement inside a union block needs its own trailing `;`,
  // including the last one before the closing `)` — omitting it is a
  // syntax error, not a silently-tolerated style choice (caught live: the
  // first version of this string dropped it and Overpass 400'd).
  const ql =
    `[out:json][timeout:15];` +
    `(is_in(${lat},${lng});area._;);out tags;` +
    `(node(around:${RADIUS_M},${lat},${lng});` +
    `way(around:${RADIUS_M},${lat},${lng});` +
    `relation(around:${RADIUS_M},${lat},${lng}););` +
    `out tags center ${RAW_CAP};`;
  let elements: OsmElement[] | undefined;
  const failures: unknown[] = [];
  for (const [i, { url, timeoutMs }] of OVERPASS_ENDPOINTS.entries()) {
    if (i > 0) onBackup?.();
    try {
      elements = await fetchOverpass(url, timeoutMs, ql, signal);
      break;
    } catch (err) {
      // The caller cancelled (popup replaced/closed): don't try the backup.
      if (signal?.aborted) throw err;
      failures.push(err);
    }
  }
  if (!elements) throw new AggregateError(failures, "All Overpass instances failed");

  const areas = elements
    .filter((e) => e.type === "area" && hasCuratedTags(e))
    .sort((a, b) => {
      const ka = areaSortKey(a);
      const kb = areaSortKey(b);
      return ka[0] - kb[0] || ka[1] - kb[1];
    });
  const nearby = elements
    .filter((e) => e.type !== "area" && hasCuratedTags(e))
    .sort((a, b) => distanceM(pt, a) - distanceM(pt, b));

  return { areas, nearby };
}
