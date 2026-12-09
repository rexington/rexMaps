"use client";

import {
  GeolocateControl,
  Map as MaplibreMap,
  NavigationControl,
  Popup,
  ScaleControl,
  type GeoJSONSource,
  type LngLat as MaplibreLngLat,
  type MapMouseEvent,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import { elevationAt } from "@/lib/elevation";
import { metersToFeet, type LngLat } from "@/lib/geo";
import { buildStyle } from "@/lib/layers/compositor";
import { HeadingModeControl, ZoomLevelControl } from "@/lib/mapControls";
import { configureMapWorkers, watchMapWorkers } from "@/lib/mapWorkers";
import { useOnline } from "@/lib/online";
import {
  cachedOverlayData,
  customSourceId,
  loadOverlayInto,
  type CustomOverlayDef,
} from "@/lib/layers/customOverlay";
import type { ActiveLayer } from "@/lib/layers/types";
import {
  DRAFT_SOURCE,
  EMPTY_FC,
  OBJECTS_SOURCE,
  draftFeatureCollection,
} from "@/lib/layers/objectLayers";
import { mapRef } from "@/lib/mapRef";
import { ensureMarkerIcons } from "@/lib/markerIcons";
import { objectsToFeatureCollection } from "@/lib/objects";
import { curatedTags, queryOsmFeatures, type OsmElement, type OsmQueryResult } from "@/lib/osmQuery";
import {
  appendDraftPoint,
  loadCustomOverlays,
  moveObjectVertex,
  refitObjectVertex,
  scheduleDraftPreview,
  splitObjectAtVertex,
  useMapStore,
} from "@/store/mapStore";
import LayerPanel from "./LayerPanel";
import ObjectsPanel from "./ObjectsPanel";
import ProfilePanel from "./ProfilePanel";
import SearchBox from "./SearchBox";
import Toolbar, { DrawHint } from "./Toolbar";
import { registerSentinelProtocol } from "@/lib/layers/sentinel";
import { registerSlopeProtocol } from "@/lib/layers/slope";

configureMapWorkers();
// slope://terrarium/{z}/{x}/{y} tiles, computed client-side from the DEM.
registerSlopeProtocol();
// sentinel://tile/{z}/{x}/{y} — rewrites TILEMATRIX for the CDSE WMTS grid.
registerSentinelProtocol();

function currentObjectsFC() {
  const s = useMapStore.getState();
  return objectsToFeatureCollection(s.objects, s.selectedId);
}

function currentDraftFC() {
  const s = useMapStore.getState();
  if (!s.draft || (s.tool !== "line" && s.tool !== "polygon")) return EMPTY_FC;
  return draftFeatureCollection(s.tool, s.draft);
}

function setSourceData(map: MaplibreMap, id: string, data: ReturnType<typeof currentObjectsFC>) {
  const src = map.getSource(id) as GeoJSONSource | undefined;
  src?.setData(data);
}

// Pixel padding around click/hover points so thin lines are easier to grab
// than their exact rendered width.
const HIT_PAD = 4;
function hitBox(point: MapMouseEvent["point"]): [[number, number], [number, number]] {
  return [
    [point.x - HIT_PAD, point.y - HIT_PAD],
    [point.x + HIT_PAD, point.y + HIT_PAD],
  ];
}

/** Topmost drawn object at a screen point (markers beat lines beat polygons). */
function hitTest(map: MaplibreMap, point: MapMouseEvent["point"]): string | null {
  const rank = { marker: 0, line: 1, polygon: 2 } as Record<string, number>;
  const hits = map
    .queryRenderedFeatures(hitBox(point))
    .filter((f) => f.source === OBJECTS_SOURCE && !f.properties?.handle)
    .sort((a, b) => (rank[a.properties?.kind] ?? 9) - (rank[b.properties?.kind] ?? 9));
  return (hits[0]?.properties?.id as string | undefined) ?? null;
}

/** Drag handle (selected object's vertex) at a screen point, if any. */
function handleAt(
  map: MaplibreMap,
  point: MapMouseEvent["point"],
): { id: string; idx: number } | null {
  const hit = map
    .queryRenderedFeatures(point)
    .find((f) => f.source === OBJECTS_SOURCE && f.properties?.handle);
  if (!hit) return null;
  return { id: hit.properties!.id as string, idx: hit.properties!.idx as number };
}

const isCustomOverlaySource = (source: unknown) =>
  typeof source === "string" && source.startsWith("custom-overlay:");

/** A custom-overlay feature (any layer) at a screen point, if any. */
function customOverlayFeatureAt(map: MaplibreMap, point: MapMouseEvent["point"]) {
  return map
    .queryRenderedFeatures(hitBox(point))
    .find((f) => isCustomOverlaySource(f.source));
}

/** Builds popup content from raw feature properties via textContent only —
 * this data comes from a user-supplied third-party URL, so it must never be
 * parsed as HTML (see showCustomOverlayPopup). */
function buildPopupContent(props: Record<string, unknown>): HTMLElement {
  const container = document.createElement("div");
  container.style.fontSize = "12px";
  container.style.maxHeight = "200px";
  container.style.overflowY = "auto";
  const entries = Object.entries(props).filter(
    ([, v]) => v !== null && v !== undefined && v !== "",
  );
  if (entries.length === 0) {
    container.textContent = "No attributes";
    container.style.color = "#6b7280";
    return container;
  }
  const table = document.createElement("table");
  table.style.borderCollapse = "collapse";
  for (const [k, v] of entries) {
    const row = table.insertRow();
    const keyCell = row.insertCell();
    keyCell.textContent = k;
    keyCell.style.paddingRight = "8px";
    keyCell.style.color = "#6b7280";
    keyCell.style.verticalAlign = "top";
    const valCell = row.insertCell();
    valCell.textContent = String(v);
  }
  container.appendChild(table);
  return container;
}

function showCustomOverlayPopup(map: MaplibreMap, e: MapMouseEvent) {
  const hit = customOverlayFeatureAt(map, e.point);
  if (!hit) return;
  new Popup({ closeButton: true, maxWidth: "260px" })
    .setLngLat(e.lngLat)
    .setDOMContent(buildPopupContent(hit.properties ?? {}))
    .addTo(map);
}

/** One heading + curated tag table per matched element, reusing
 * buildPopupContent's textContent-only rendering (this is third-party OSM
 * data, same trust posture as a custom overlay's properties). Tags are
 * pre-filtered (see curatedTags) — an admin boundary can carry hundreds of
 * per-language name tags that would otherwise flood the popup. */
function appendElementRows(container: HTMLElement, elements: OsmElement[], cap: number) {
  const shown = elements.slice(0, cap);
  for (const el of shown) {
    const tags = curatedTags(el.tags);
    const heading = document.createElement("div");
    heading.style.fontWeight = "600";
    heading.style.marginTop = "8px";
    // Fall back to the first *curated* value, not the first raw tag — every
    // element here has at least one curated tag (see hasCuratedTags), so
    // the heading never references something the table below doesn't show.
    heading.textContent = `${tags.name ?? Object.values(tags)[0]} · ${el.type}`;
    container.appendChild(heading);
    container.appendChild(buildPopupContent(tags));
  }
  if (elements.length > shown.length) {
    const more = document.createElement("p");
    more.style.color = "#6b7280";
    more.style.marginTop = "8px";
    more.textContent = `+${elements.length - shown.length} more`;
    container.appendChild(more);
  }
}

function buildOsmQueryContent({ areas, nearby }: OsmQueryResult): HTMLElement {
  const container = document.createElement("div");
  container.style.fontSize = "12px";
  container.style.maxHeight = "320px";
  container.style.overflowY = "auto";
  if (areas.length === 0 && nearby.length === 0) {
    container.textContent = "Nothing tagged found here";
    container.style.color = "#6b7280";
    return container;
  }
  if (areas.length > 0) {
    const label = document.createElement("div");
    label.style.fontSize = "10px";
    label.style.fontWeight = "700";
    label.style.textTransform = "uppercase";
    label.style.letterSpacing = "0.03em";
    label.style.color = "#059669";
    label.textContent = "Encloses this spot";
    container.appendChild(label);
    appendElementRows(container, areas, 10);
  }
  if (nearby.length > 0) {
    const label = document.createElement("div");
    label.style.fontSize = "10px";
    label.style.fontWeight = "700";
    label.style.textTransform = "uppercase";
    label.style.letterSpacing = "0.03em";
    label.style.color = "#059669";
    label.style.marginTop = areas.length > 0 ? "10px" : "0";
    label.textContent = "Nearby";
    container.appendChild(label);
    appendElementRows(container, nearby, 15);
  }
  return container;
}

/** Loading indicator shown immediately, before the Overpass fetch resolves —
 * a click-triggered network call has no other "this is working" signal. */
function loadingPopupContent(text = "Querying OpenStreetMap…"): HTMLElement {
  const el = document.createElement("div");
  el.style.fontSize = "12px";
  el.style.color = "#6b7280";
  el.textContent = text;
  return el;
}

/** Whether the map's current style can take a `setStyle(..., {diff: true})`.
 * This is MapLibre's own precondition for diffing (`Style._checkLoaded`),
 * which is set once the style JSON and sprite have loaded. It is not
 * `map.isStyleLoaded()`: that also waits for every source's tiles, which
 * can stay false for a long time after `style.load` has already fired, so
 * waiting on `style.load` against it could hang. `_loaded` is internal and
 * not in the typings; if a MapLibre upgrade drops it, this returns true and
 * we are back to MapLibre's own fallback (a full rebuild plus a warning). */
function styleIsLoaded(map: MaplibreMap): boolean {
  const style = (map as unknown as { style?: { _loaded?: boolean } }).style;
  return style?._loaded !== false;
}

/** Sequence guard so a slow/stale response can never update a popup the
 * user has since replaced by clicking elsewhere. */
let osmQuerySeq = 0;

function showOsmQueryPopup(map: MaplibreMap, e: Pick<MapMouseEvent, "lngLat">) {
  const mySeq = ++osmQuerySeq;
  const popup = new Popup({ closeButton: true, maxWidth: "280px" })
    .setLngLat(e.lngLat)
    .setDOMContent(loadingPopupContent())
    .addTo(map);
  // Closing the popup (including by clicking elsewhere on the map) cancels
  // the request, so a slow backup query isn't left running for nothing.
  const abort = new AbortController();
  popup.on("close", () => abort.abort());
  queryOsmFeatures([e.lngLat.lng, e.lngLat.lat], abort.signal, () => {
    if (mySeq !== osmQuerySeq || !popup.isOpen()) return;
    popup.setDOMContent(
      loadingPopupContent("Main OpenStreetMap server unavailable — trying a backup (can take ~30s)…"),
    );
  })
    .then((result) => {
      if (mySeq !== osmQuerySeq || !popup.isOpen()) return;
      popup.setDOMContent(buildOsmQueryContent(result));
    })
    .catch((err) => {
      if (abort.signal.aborted) return; // popup closed; nothing to report
      console.warn("OSM feature query failed", err);
      if (mySeq !== osmQuerySeq || !popup.isOpen()) return;
      const el = document.createElement("div");
      el.style.fontSize = "12px";
      el.style.color = "#b91c1c";
      el.textContent = "Couldn't reach OpenStreetMap — try again.";
      popup.setDOMContent(el);
    });
}

type ContextMenuState = { lngLat: MaplibreLngLat; x: number; y: number };

// Matches ContextMenu's w-56 plus an approximation of its rendered height
// (4 rows + padding) — used only to keep the menu from opening off-screen,
// so an approximate height is fine.
const CONTEXT_MENU_W = 224;
const CONTEXT_MENU_H = 196;

function clampMenuPos(x: number, y: number, boundsW: number, boundsH: number) {
  return {
    x: Math.max(4, Math.min(x, boundsW - CONTEXT_MENU_W - 4)),
    y: Math.max(4, Math.min(y, boundsH - CONTEXT_MENU_H - 4)),
  };
}

/** Right-click (desktop) / long-press (mobile) context menu: coordinates
 * (with copy), the OSM feature query that direct right-click used to run
 * immediately, adding a marker at the spot, and a NOAA forecast link.
 * Closes itself on any pointerdown outside its own DOM node — see MapView's
 * "movestart"/Escape handling for the other two close paths. */
function ContextMenu({
  map,
  state,
  onClose,
}: {
  map: MaplibreMap;
  state: ContextMenuState;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    // Capturing phase + pointerdown (not click): fires before the map's own
    // click handling, and — critically for the long-press-open path — the
    // touch that opened this menu has already had its one real pointerdown
    // fire *before* this effect ever attaches (the long-press timer only
    // fires ~500ms after that), so this can't self-close the menu it just
    // opened. The synthetic "click" a touch device fires after a long-press
    // is a separate, already-handled concern (see justLongPressed).
    function onPointerDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose]);

  const { lng, lat } = state.lngLat;
  const coordText = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;

  async function copyCoords() {
    try {
      await navigator.clipboard.writeText(coordText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      prompt("Copy this location:", coordText);
    }
  }

  function runQuery() {
    showOsmQueryPopup(map, { lngLat: state.lngLat });
    onClose();
  }

  function placeMarker() {
    useMapStore.getState().addMarker([lng, lat]);
    onClose();
  }

  const weatherUrl = `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lng}&site=all&smap=1`;
  const itemClass =
    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-gray-700 hover:bg-gray-100";

  return (
    <div
      ref={ref}
      style={{ left: state.x, top: state.y }}
      className="absolute z-20 w-56 overflow-hidden rounded-lg bg-white/95 py-1 shadow-lg ring-1 ring-black/5"
    >
      <button onClick={copyCoords} className={`${itemClass} justify-between`}>
        <span className="tabular-nums">{copied ? "Copied!" : coordText}</span>
        <svg
          viewBox="0 0 24 24"
          className="h-4 w-4 shrink-0"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="8" y="8" width="12" height="12" rx="2" />
          <path d="M4 16V6a2 2 0 0 1 2-2h10" />
        </svg>
      </button>
      <hr className="border-gray-200" />
      <button onClick={runQuery} className={itemClass}>
        <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v5" strokeLinecap="round" />
          <circle cx="12" cy="7.5" r="1" fill="currentColor" stroke="none" />
        </svg>
        What&apos;s here?
      </button>
      <button onClick={placeMarker} className={itemClass}>
        <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="currentColor">
          <path d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z" />
        </svg>
        Add marker here
      </button>
      <a href={weatherUrl} target="_blank" rel="noopener noreferrer" onClick={onClose} className={itemClass}>
        <svg
          viewBox="0 0 24 24"
          className="h-4 w-4 shrink-0"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M7 18a4 4 0 1 1 .9-7.9A5.5 5.5 0 0 1 18.5 12a3.5 3.5 0 0 1-.5 6.5" />
          <path d="M4 21h1M9 21h1M14 21h1" />
        </svg>
        NOAA forecast ↗
      </a>
    </div>
  );
}

/** Custom-overlay defs whose source is actually present in the applied
 * style right now — mirrors the compositor's own skip condition exactly
 * (`!entry.visible || entry.opacity === 0`), since those are the only
 * entries the compositor gives a source to at all. */
function activeCustomOverlays(
  stack: ActiveLayer[],
  customOverlays: CustomOverlayDef[],
): CustomOverlayDef[] {
  const out: CustomOverlayDef[] = [];
  for (const l of stack) {
    if (!l.visible || l.opacity === 0) continue;
    const def = customOverlays.find((c) => c.id === l.defId);
    if (def) out.push(def);
  }
  return out;
}

/** Stable key for "which overlays are actually rendered," independent of
 * opacity value/order/any other stack entry — deliberately does NOT change
 * on an ordinary opacity slider drag, so that alone can't retrigger a WFS
 * refetch (verified this was happening: any stack-array change, including
 * an unrelated layer's opacity, re-fired the fetch unconditionally). */
function overlaySignature(active: CustomOverlayDef[]): string {
  return active
    .map((d) => d.id)
    .sort()
    .join(",");
}

function currentBbox(map: MaplibreMap): [number, number, number, number] {
  const b = map.getBounds();
  return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
}

/** Refetches every active custom overlay for the current viewport. Called
 * right after a style rebuild (so freshly-added empty sources get populated)
 * and, debounced, whenever the viewport changes (see CustomOverlayData). */
function refreshCustomOverlays(
  map: MaplibreMap,
  active: CustomOverlayDef[],
  signal: AbortSignal | undefined,
  setStatus: (id: string, status: { loading: boolean; error: string | null }) => void,
) {
  if (active.length === 0) return;
  const bbox = currentBbox(map);
  for (const def of active) {
    loadOverlayInto(map, def, bbox, signal, setStatus);
  }
}

// Settle period after the viewport (or the set of active overlays) changes
// before actually refetching — long enough that a flurry of small pan/zoom
// adjustments over a second or two coalesces into one fetch at the end,
// rather than firing after every brief pause.
const VIEWPORT_SETTLE_MS = 800;

/** Live-refetches active custom overlays as the user pans/zooms. Rendered
 * unconditionally from MapView's JSX (not inside a collapsible panel) — a
 * layer's data source has to keep updating even while LayerPanel is closed,
 * which it defaults to since the mobile layout pass. */
function CustomOverlayData() {
  const stack = useMapStore((s) => s.stack);
  const customOverlays = useMapStore((s) => s.customOverlays);
  const viewport = useMapStore((s) => s.viewport);
  const setStatus = useMapStore((s) => s.setCustomOverlayStatus);
  const active = activeCustomOverlays(stack, customOverlays);
  const signature = overlaySignature(active);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || active.length === 0) return;
    const controller = new AbortController();
    const t = setTimeout(() => {
      refreshCustomOverlays(map, active, controller.signal, setStatus);
    }, VIEWPORT_SETTLE_MS);
    return () => {
      clearTimeout(t);
      controller.abort();
    };
    // `active` is recomputed fresh every render from the same inputs
    // `signature` already captures (plus viewport) — depending on it
    // directly would defeat the point of a stable key (a new array every
    // render), so it's intentionally left out here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, viewport, setStatus]);

  return null;
}

export default function MapView() {
  const containerRef = useRef<HTMLDivElement>(null);
  const buildSeq = useRef(0);
  const prevOverlaySig = useRef<string>("");
  const [elevationM, setElevationM] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const stack = useMapStore((s) => s.stack);
  const sentinel = useMapStore((s) => s.sentinel);
  const customOverlays = useMapStore((s) => s.customOverlays);
  const selectedObj = useMapStore((s) => s.objects.find((o) => o.id === s.selectedId));
  const setSelected = useMapStore((s) => s.setSelected);
  // "Possible routes" hint: only while actually drawing a snapped line.
  const trailOverlay = useMapStore((s) => s.tool === "line" && s.snapEnabled);
  const online = useOnline();

  // Fetch this account's custom overlays once. Not persisted locally (see
  // mapStore.ts), so this is the only thing that populates them after load —
  // a saved map's stack can already reference an overlay id before this
  // resolves; the build effect below picks it up once customOverlays changes.
  useEffect(() => {
    loadCustomOverlays();
  }, []);

  // Init once.
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const { viewport } = useMapStore.getState();
    const map = new MaplibreMap({
      container: containerRef.current,
      style: { version: 8, sources: {}, layers: [] },
      center: [viewport.lng, viewport.lat],
      zoom: viewport.zoom,
      attributionControl: { compact: true },
    });
    // Compass button replaced by HeadingModeControl (north-up/direction-up).
    map.addControl(new NavigationControl({ showCompass: false }), "bottom-right");
    const geolocate = new GeolocateControl({
      positionOptions: { enableHighAccuracy: true },
      trackUserLocation: true,
    });
    map.addControl(geolocate, "bottom-right");
    map.addControl(new HeadingModeControl(geolocate), "bottom-right");
    // Zoom first: bottom corners prepend each new control, so this lands
    // after the scale bar in the DOM and floats onto the same row (see
    // ZoomLevelControl) instead of stacking into the elevation readout.
    map.addControl(new ZoomLevelControl(), "bottom-left");
    map.addControl(new ScaleControl({ unit: "imperial" }), "bottom-left");

    map.on("moveend", () => {
      const c = map.getCenter();
      useMapStore.getState().setViewport({
        lng: +c.lng.toFixed(5),
        lat: +c.lat.toFixed(5),
        zoom: +map.getZoom().toFixed(2),
      });
    });
    // A stale context menu floating over the wrong spot after a pan/zoom
    // would be misleading (its coordinates/marker-placement no longer match
    // what's under it) — "move" covers pan and zoom alike in maplibre.
    map.on("movestart", () => setContextMenu(null));

    // --- Drawing interactions (read state via getState to avoid stale closures)
    const lngLat = (e: MapMouseEvent): LngLat => [e.lngLat.lng, e.lngLat.lat];
    let justDragged = false;

    function openContextMenu(e: Pick<MapMouseEvent, "lngLat" | "point">) {
      const rect = containerRef.current?.getBoundingClientRect();
      const pos = rect
        ? clampMenuPos(e.point.x, e.point.y, rect.width, rect.height)
        : { x: e.point.x, y: e.point.y };
      setContextMenu({ lngLat: e.lngLat, x: pos.x, y: pos.y });
    }

    map.on("click", (e) => {
      const s = useMapStore.getState();
      switch (s.tool) {
        case "marker":
          s.addMarker(lngLat(e));
          break;
        case "line":
        case "polygon":
          appendDraftPoint(lngLat(e));
          break;
        case "query":
          showOsmQueryPopup(map, e);
          break;
        case "select":
          // Ignore the click that ends a vertex drag; keep selection when
          // clicking a drag handle. Also ignore the click a touch device
          // synthesizes after a long-press already opened the query popup.
          if (justDragged) {
            justDragged = false;
          } else if (justLongPressed) {
            justLongPressed = false;
          } else if (!handleAt(map, e.point)) {
            // Drawn objects win the hit-test over custom-overlay features.
            const objId = hitTest(map, e.point);
            s.setSelected(objId);
            if (!objId) showCustomOverlayPopup(map, e);
          }
          break;
      }
    });

    // Right-click (desktop) / long-press (mobile, which has no native
    // right-click) opens a small context menu at that spot — coordinates
    // (with copy), the OSM feature query direct right-click used to run,
    // add-marker, and a NOAA forecast link. Inspired by OSM.org's own
    // right-click "Query features" gesture. Only while the pointer tool is
    // active, so it never fights drawing.
    map.on("contextmenu", (e) => {
      if (useMapStore.getState().tool === "select") openContextMenu(e);
    });

    const LONG_PRESS_MS = 500;
    const LONG_PRESS_MOVE_TOLERANCE = 10; // px — cancels if it turns into a pan
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let longPressStart: { x: number; y: number } | null = null;
    let justLongPressed = false;
    function clearLongPress() {
      if (longPressTimer) clearTimeout(longPressTimer);
      longPressTimer = null;
      longPressStart = null;
    }
    map.on("touchstart", (e) => {
      clearLongPress();
      if (useMapStore.getState().tool !== "select" || e.points.length !== 1) return;
      longPressStart = { x: e.point.x, y: e.point.y };
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        justLongPressed = true;
        openContextMenu(e);
      }, LONG_PRESS_MS);
    });
    map.on("touchmove", (e) => {
      if (!longPressStart) return;
      const dx = e.point.x - longPressStart.x;
      const dy = e.point.y - longPressStart.y;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_TOLERANCE) clearLongPress();
    });
    map.on("touchend", clearLongPress);
    map.on("touchcancel", clearLongPress);

    // Vertex drag editing: grab a handle, adjacent legs go straight while
    // dragging, snapped legs re-route on release.
    map.on("mousedown", (e) => {
      const s = useMapStore.getState();
      if (s.tool !== "select" || !s.selectedId) return;
      const handle = handleAt(map, e.point);
      if (!handle) return;
      e.preventDefault(); // suppress map drag-pan
      if (s.splitting) {
        splitObjectAtVertex(handle.id, handle.idx);
        justDragged = true; // suppress the click that follows, same as a drag
        return;
      }
      map.getCanvas().style.cursor = "grabbing";
      const onMove = (ev: MapMouseEvent) =>
        moveObjectVertex(handle.id, handle.idx, lngLat(ev));
      const onUp = () => {
        map.off("mousemove", onMove);
        map.getCanvas().style.cursor = "";
        justDragged = true;
        refitObjectVertex(handle.id, handle.idx);
      };
      map.on("mousemove", onMove);
      map.once("mouseup", onUp);
    });

    map.on("dblclick", (e) => {
      const s = useMapStore.getState();
      if (s.tool === "line" || s.tool === "polygon") {
        e.preventDefault();
        s.draftFinish();
      }
    });

    map.on("mousemove", (e) => {
      const s = useMapStore.getState();
      if (s.draft) {
        s.draftCursor(lngLat(e));
        scheduleDraftPreview();
      } else if (s.tool === "select") {
        const onHandle = handleAt(map, e.point);
        map.getCanvas().style.cursor = onHandle
          ? s.splitting
            ? "crosshair"
            : "grab"
          : hitTest(map, e.point) || customOverlayFeatureAt(map, e.point)
            ? "pointer"
            : "";
      }
    });

    // DEM elevation readout at the cursor. Trailing-throttled: tile-cache
    // hits resolve fast but are still async, and mousemove can fire well
    // over 60/sec — only the latest pending point survives each tick.
    const ELEVATION_THROTTLE_MS = 120;
    let elevationTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingElevationPt: LngLat | null = null;
    map.on("mousemove", (e) => {
      pendingElevationPt = lngLat(e);
      if (elevationTimer) return;
      elevationTimer = setTimeout(() => {
        elevationTimer = null;
        const pt = pendingElevationPt;
        if (pt) elevationAt(pt).then((m) => setElevationM(m));
      }, ELEVATION_THROTTLE_MS);
    });
    map.on("mouseout", () => setElevationM(null));

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      )
        return;
      const s = useMapStore.getState();
      if (e.key === "Enter" && s.draft) {
        s.draftFinish();
      } else if (e.key === "Escape") {
        setContextMenu(null);
        if (s.draft) s.draftCancel();
        else if (s.splitting) s.setSplitting(false);
        else if (s.tool !== "select") s.setTool("select");
        else s.setSelected(null);
      } else if (
        (e.key === "Delete" ||
          e.key === "Backspace" ||
          (e.key === "z" && (e.metaKey || e.ctrlKey))) &&
        s.draft
      ) {
        e.preventDefault();
        s.draftUndo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && s.selectedId) {
        s.removeObject(s.selectedId);
      } else if (e.key === "s" && s.tool === "line") {
        s.toggleSnap();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    // --- Fast-path store subscription: data + interaction state (no re-render)
    const unsubscribe = useMapStore.subscribe((s, prev) => {
      if (s.objects !== prev.objects || s.selectedId !== prev.selectedId) {
        if (s.objects !== prev.objects) ensureMarkerIcons(map, s.objects);
        setSourceData(map, OBJECTS_SOURCE, currentObjectsFC());
      }
      if (s.draft !== prev.draft || s.tool !== prev.tool) {
        setSourceData(map, DRAFT_SOURCE, currentDraftFC());
      }
      if (s.tool !== prev.tool) {
        map.getCanvas().style.cursor = s.tool === "select" ? "" : "crosshair";
        if (s.tool === "select") map.doubleClickZoom.enable();
        else map.doubleClickZoom.disable();
      }
    });

    mapRef.current = map;
    // Icons for whatever markers were already loaded from persisted state —
    // the subscribe fast-path above only fires on later *changes*.
    ensureMarkerIcons(map, useMapStore.getState().objects);
    // Debug/console access (harmless in prod; used by headless verification).
    (window as unknown as { __rexmap?: MaplibreMap }).__rexmap = map;
    (window as unknown as { __rexstore?: typeof useMapStore }).__rexstore =
      useMapStore;
    const stopWorkerWatch = watchMapWorkers(map);
    return () => {
      stopWorkerWatch();
      unsubscribe();
      window.removeEventListener("keydown", onKeyDown);
      if (elevationTimer) clearTimeout(elevationTimer);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Rebuild style whenever the layer stack, Sentinel options (which change
  // that layer's tile URLs), or the trail-overlay condition changes; embeds
  // current object data.
  useEffect(() => {
    const seq = ++buildSeq.current;
    let cancelled = false;
    // Custom-overlay sources are always seeded empty by the compositor, so a
    // rebuild needs to repopulate them — but only the ones that just became
    // active. Every style rebuild (any stack change at all — including an
    // unrelated layer's opacity) used to unconditionally refetch every
    // active overlay; gating on the signature is what stops an opacity drag
    // from hitting the WFS server.
    const active = activeCustomOverlays(stack, customOverlays);
    const signature = overlaySignature(active);
    buildStyle(stack, currentObjectsFC(), currentDraftFC(), {
      trailOverlay,
      customOverlays,
      offline: !online,
    }).then((style) => {
      if (cancelled || seq !== buildSeq.current) return;
      const map = mapRef.current;
      if (!map) return;
      // A diff against a style that hasn't finished loading (the initial
      // empty style, or a previous full rebuild still in flight) fails, and
      // MapLibre falls back to rebuilding from scratch with a console
      // warning. Wait for the current style to load, then diff. The
      // cancellation guard above runs again when the deferred apply fires.
      if (!styleIsLoaded(map)) {
        const onLoad = () => apply(style);
        map.once("style.load", onLoad);
        cancelDeferred = () => map.off("style.load", onLoad);
        return;
      }
      apply(style);
    });
    let cancelDeferred: (() => void) | undefined;
    const apply = (style: StyleSpecification) => {
      if (cancelled || seq !== buildSeq.current) return;
      const map = mapRef.current;
      if (!map) return;
      map.setStyle(style, { diff: true });
      // Defensive: re-ensure marker images in case setStyle reset them.
      ensureMarkerIcons(map, useMapStore.getState().objects);
      // The rebuild just recreated every active overlay's source empty —
      // restore whatever was already displayed, no network involved. Without
      // this, any rebuild NOT triggered by a real data change (an unrelated
      // layer's opacity, sentinel/trailOverlay state) would blank overlays
      // out until the next real fetch happened to run.
      for (const def of active) {
        const cached = cachedOverlayData(def.id);
        if (!cached) continue;
        (map.getSource(customSourceId(def.id)) as GeoJSONSource | undefined)?.setData(cached);
      }
      // Compare-and-set only here, past the cancellation guard above — Next
      // dev's Strict Mode double-invokes this effect (mount, cleanup, mount
      // again) on first render; if the ref were written eagerly at the top
      // of the effect, the first (cancelled) invocation would claim the
      // signature and the surviving invocation would see "no change" and
      // skip the fetch entirely, silently leaving new overlays empty.
      if (signature !== prevOverlaySig.current) {
        prevOverlaySig.current = signature;
        refreshCustomOverlays(map, active, undefined, useMapStore.getState().setCustomOverlayStatus);
      }
    };
    return () => {
      cancelled = true;
      cancelDeferred?.();
    };
  }, [stack, sentinel, trailOverlay, customOverlays, online]);

  return (
    <div className="relative h-dvh w-full">
      {/* Explicit h/w: maplibre's stylesheet forces position:relative on this
          div, so absolute-positioning classes can't size it. */}
      <div ref={containerRef} className="h-full w-full" />
      {/* Mobile: vertical stack on the right, clear of the top corner
          dropdowns. sm: and up: horizontal, top-center (original layout). */}
      {/* z-20, not z-10 like the corner panels: at moderate desktop widths
          (confirmed overlapping at 950px with a corner panel open and the
          search box open) their reserved columns collide, since all three
          float independently at top-2 (see ObjectsPanel.tsx's positioning
          note). A higher z-index doesn't fix the geometry, but it keeps the
          thing the user is actively typing into always on top and
          clickable rather than partly hidden under a static panel. */}
      <div className="absolute right-2 top-20 z-20 flex flex-col items-end gap-2 sm:left-1/2 sm:right-auto sm:top-2 sm:flex-row sm:items-start sm:-translate-x-1/2">
        <Toolbar />
        <SearchBox />
      </div>
      <DrawHint />
      <ObjectsPanel />
      <LayerPanel />
      <ProfilePanel obj={selectedObj} onClose={() => setSelected(null)} />
      <CustomOverlayData />
      {contextMenu && mapRef.current && (
        <ContextMenu map={mapRef.current} state={contextMenu} onClose={() => setContextMenu(null)} />
      )}
      {elevationM !== null && (
        <div className="absolute bottom-8 left-2 z-10 rounded-md bg-white/95 px-2 py-1 text-xs tabular-nums text-gray-700 shadow">
          {metersToFeet(elevationM).toLocaleString()} ft
        </div>
      )}
    </div>
  );
}
