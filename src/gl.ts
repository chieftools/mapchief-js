/**
 * `@chieftools/mapchief/gl` — the map drawn by **rijwind-gl**, Map Chief's own WebGPU
 * engine (3D terrain, real building shapes, trees, sun and shadows), with the
 * MapLibre `Map` as the automatic fallback.
 *
 * ```ts
 * import { createMap, MapStyle } from "@chieftools/mapchief/gl";
 * import "@chieftools/mapchief/style.css"; // for the MapLibre fallback
 *
 * const { renderer, map } = await createMap({
 *   container: "map", apiKey: "rw_live_…", style: MapStyle.STREETS,
 *   center: [4.89, 52.37], zoom: 16, pitch: 60,
 * });
 * // renderer === "rijwind-gl" (WebGPU) or "maplibre" (everything else)
 * ```
 *
 * The engine is its own package, `@chieftools/mapchief-engine` (proprietary,
 * shipped compiled), which this one depends on at an exact version. Your
 * bundler gives it its own chunk; browsers without WebGPU never download it.
 * MapLibre is a chunk of its own too: browsers that run the engine don't
 * download that one.
 *
 * Which renderer:
 * - **rijwind-gl** when the browser has WebGPU, `engine` isn't `'maplibre'`,
 *   and the options are ones the engine draws: a hosted `MapStyle`.
 * - **MapLibre** (`Map` from `@chieftools/mapchief`, unchanged) otherwise — a custom
 *   style, or a MapLibre option the engine would ignore (`hash`,
 *   `maxBounds`, `transformRequest`, a projection other than mercator) — and when
 *   the engine fails to start, or later loses its GPU device for good: then
 *   the engine map is removed, a MapLibre map takes its place in the same
 *   container at the same camera, and `onFallback(map)` tells you. With
 *   `engine: 'rijwind-gl'` neither happens: start-up rejects, and a later
 *   loss only fires `error` with `fatal: true`.
 *
 * Both maps have `Marker` / `Popup` (`new map.Popup()`): the engine's own, or
 * maplibre-gl's on the fallback. `map` is a union type; for code that runs on
 * either, type it as {@link MapLibreCompatibleMap}.
 *
 * Same style names, same tile session billing (1 unit per map session). `tokenUrl` points both maps
 * at your own token endpoint instead of the API key's: see `MapChiefMapOptions.tokenUrl`.
 *
 * MapLibre code runs on the engine map with only the constructor swapped
 * (`new Map(options)` → `(await createMap(options)).map`): the MapLibre
 * options `bounds` + `fitBoundsOptions`, `minZoom` / `maxZoom`, `minPitch` / `maxPitch`, the gesture
 * switches (`dragRotate`, `touchPitch`, …, `interactive`) and
 * `attributionControl` are honoured; the map has MapLibre's camera methods
 * (`fitBounds`, `getZoom`, `zoomIn`, …), interaction handlers
 * (`map.touchZoomRotate.disableRotation()`), `addControl` (maplibre-gl's own
 * `NavigationControl` works on it), `style.load`, clustered GeoJSON sources
 * with `getClusterExpansionZoom`, and maplibre-gl's own `Popup`
 * (`new maplibregl.Popup().addTo(map)`, tested with maplibre-gl 5.x). GeoJSON
 * `data` may be a URL (also in `setData`), `generateId` numbers features, and
 * `addImage` / `loadImage` / `hasImage` / `updateImage` / `removeImage` give
 * `icon-image` its own pictures. A MapLibre method the engine doesn't have yet
 * says so (looks such as `setSky` / `setTerrain` are ignored with a warning;
 * `querySourceFeatures` throws).
 *
 * Every part of the 3D map can be switched, at the start and later: buildings (plain or textured), trees, terrain,
 * shadows, street detail, contour lines, tilt (see {@link CreateMapOptions}); `flat: true` makes it a 2D map. The light
 * can follow the sun or the visitor's dark mode (`lightPreset: 'auto'` / `'system'`).
 *
 * The engine map also has a field of view (`fov` option,
 * MapLibre's `setVerticalFieldOfView`), light presets on every hosted style
 * (`lightPreset` option, `setLightPreset`), `cameraPosition()`,
 * `queryTerrainElevation()`, `elevation` on `getCamera()`, and
 * `setCameraCollision(false)` for apps that keep their camera clear of the
 * terrain themselves.
 */
import type {
    AddLayerObject,
    CustomLayerInterface,
    FilterSpecification,
    PointLike,
} from 'maplibre-gl';
import { config } from './config.js';
import type { MapChiefMapOptions } from './map.js';
import { MapStyle, type MapStyleValue } from './style.js';
import { lightFor, watchLight, type MapChiefLightMode } from './light.js';
import {
    MAPLIBRE_OPTIONS,
    STYLE_NAMES,
    engineBlocker,
    engineBuildings,
    engineFeatures,
    engineLanguage,
    engineStyleName,
    engineView,
    followsLight,
    withFlat,
    type MapChiefBuildings,
    type MapChiefLight,
    type MapChiefLightPreset,
} from './gl-options.js';

export { LIGHT_PRESETS, DEFAULT_FOV, type MapChiefBuildings, type MapChiefLight, type MapChiefLightPreset } from './gl-options.js';
export { sunLightPreset, type MapChiefLightMode } from './light.js';
import { withSession } from './session.js';
import { engineTokenUrls, withClient } from './token.js';
import { clientName } from './version.js';
import type { MapLanguage } from './language.js';
import type { MapChiefMapLibreMap } from './standard.js';
export type { MapChiefMapLibreMap } from './standard.js';
// Here too, so a page on the engine needs nothing from the main entry: esbuild loads MapLibre with that one.
export { MapStyle, type MapStyleValue } from './style.js';
export { config } from './config.js';

/** The version of `@chieftools/mapchief-engine` this release runs (the exact version in package.json). */
export const RWGL_VERSION = '0.5.0';

export type MapChiefStyleName =
    | 'streets'
    | 'dark'
    | 'grayscale'
    | 'white'
    | 'black'
    | 'outdoor'
    | 'satellite'
    | 'hybrid';

/**
 * The camera `getCamera()` returns. `elevation`: the terrain elevation (m above sea level, with the
 * terrain's exaggeration) the camera is placed relative to — the ground under the centre, frozen during a gesture and
 * eased to the ground after it; 0 without terrain.
 */
export type MapChiefGLCamera = { center: [number, number]; zoom: number; bearing: number; pitch: number; elevation: number };
type Camera = MapChiefGLCamera;
/** Where the camera itself is (`cameraPosition()`): `altitude` in metres above sea level. */
export type MapChiefGLCameraPosition = { lng: number; lat: number; altitude: number };

type Point = { x: number; y: number } | [number, number];
type LngLatLike = [number, number] | { lng: number; lat: number };
type LngLatBoundsLike = [LngLatLike, LngLatLike] | [number, number, number, number];
type PaddingOptions = number | { top?: number; bottom?: number; left?: number; right?: number };

/** MapLibre's `Point` (@mapbox/point-geometry): what `project()` and `e.point` are. */
export type MapChiefGLPoint = {
    x: number;
    y: number;
    add(p: { x: number; y: number }): MapChiefGLPoint;
    sub(p: { x: number; y: number }): MapChiefGLPoint;
    mult(k: number): MapChiefGLPoint;
    div(k: number): MapChiefGLPoint;
    round(): MapChiefGLPoint;
    dist(p: { x: number; y: number }): number;
    distSqr(p: { x: number; y: number }): number;
    equals(p: { x: number; y: number }): boolean;
    clone(): MapChiefGLPoint;
};
/** MapLibre's `LngLat`. */
export type MapChiefGLLngLat = {
    lng: number;
    lat: number;
    toArray(): [number, number];
    wrap(): MapChiefGLLngLat;
    distanceTo(other: { lng: number; lat: number }): number;
};

/** MapLibre's camera options for `easeTo` / `flyTo` / `jumpTo` (`center` as [lng, lat] or { lng, lat }). */
type CameraOptions = {
    center?: LngLatLike;
    zoom?: number;
    bearing?: number;
    pitch?: number;
    duration?: number;
    animate?: boolean;
    essential?: boolean;
    curve?: number;
    speed?: number;
};

/** MapLibre's interaction handler (`map.dragRotate.disable()`). */
export type MapChiefGLHandler = { enable(): void; disable(): void; isEnabled(): boolean; isActive(): boolean };

/** MapLibre's `IControl`: maplibre-gl's own controls (`NavigationControl`, …) and your own. */
export type MapChiefGLControl = {
    // `any`: a control written for maplibre-gl's Map (its own NavigationControl, …) is given the engine map.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onAdd(map: any): HTMLElement;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onRemove?(map: any): void;
    getDefaultPosition?(): ControlPosition;
};
type ControlPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/** A feature `queryRenderedFeatures` (and layer events) return: GeoJSON, plus where it was drawn. */
export type MapChiefGLFeature = {
    type: 'Feature';
    id?: string | number;
    geometry: { type: string; coordinates: unknown };
    properties: Record<string, unknown>;
    layer: { id: string; type: string; source: string; 'source-layer'?: string };
    source: string;
    sourceLayer?: string;
    state: Record<string, unknown>;
};

/** A map event (MapLibre's shape). `point` is CSS px in the container. */
export type MapChiefGLEvent = {
    type: string;
    target: MapChiefGLMap;
    originalEvent?: Event;
    point?: MapChiefGLPoint;
    lngLat?: MapChiefGLLngLat | null;
    features?: MapChiefGLFeature[];
    fatal?: boolean;
    error?: unknown;
    /** On `lightpreset`: the light that now shows. */
    lightPreset?: MapChiefLightPreset;
};

/** MapLibre's `Marker` / `Popup` API, drawn by the engine (`new map.Marker(opts).setLngLat(ll).addTo(map)`). */
export type MapChiefGLMarker = {
    setLngLat(ll: LngLatLike): MapChiefGLMarker;
    getLngLat(): { lng: number; lat: number } | null;
    addTo(map: MapLibreCompatibleMap): MapChiefGLMarker;
    remove(): MapChiefGLMarker;
    getElement(): HTMLElement;
    setPopup(popup: MapChiefGLPopup | null): MapChiefGLMarker;
    togglePopup(): MapChiefGLMarker;
    setDraggable(on: boolean): MapChiefGLMarker;
    setRotation(deg: number): MapChiefGLMarker;
    setOffset(o: Point): MapChiefGLMarker;
    setOpacity(opacity?: string, occludedOpacity?: string): MapChiefGLMarker;
    on(type: 'dragstart' | 'drag' | 'dragend', fn: (e: { type: string }) => void): MapChiefGLMarker;
    off(type: string, fn: (e: unknown) => void): MapChiefGLMarker;
};
export type MapChiefGLPopup = {
    setLngLat(ll: LngLatLike): MapChiefGLPopup;
    setHTML(html: string): MapChiefGLPopup;
    setText(text: string): MapChiefGLPopup;
    setDOMContent(node: Node): MapChiefGLPopup;
    addTo(map: MapLibreCompatibleMap): MapChiefGLPopup;
    remove(): MapChiefGLPopup;
    isOpen(): boolean;
    getElement(): HTMLElement;
    on(type: 'open' | 'close', fn: (e: { type: string }) => void): MapChiefGLPopup;
    off(type: string, fn: (e: unknown) => void): MapChiefGLPopup;
};

/**
 * A WebGPU custom layer (MapLibre's `CustomLayerInterface` is WebGL and cannot draw here). `render` gets one pass on
 * the map's colour target; `args` carries `device`, `matrix`, `relativeMatrix` + `origin`, `depthView` (reversed Z),
 * `size`, `zoom`, … — see the engine docs. After a style rebuild `onAdd` is called again with the new map's device.
 */
export type MapChiefGLCustomLayer = {
    id: string;
    type: 'custom';
    onAdd?(map: MapChiefGLMap, device: unknown): void;
    prerender?(encoder: unknown, args: Record<string, unknown>): void;
    render(pass: unknown, args: Record<string, unknown>): void;
    onRemove?(map: MapChiefGLMap, device: unknown): void;
};

/** A layer event (`map.on('click', 'my-layer', fn)`): where it happened and the features hit are always set. */
export type MapChiefGLLayerEvent = MapChiefGLEvent & { point: MapChiefGLPoint; lngLat: MapChiefGLLngLat; features: MapChiefGLFeature[] };

type Listener = (e: MapChiefGLEvent) => void;
type LayerListener = (e: MapChiefGLLayerEvent) => void;

/** A GeoJSON source (`getSource(id)`); a clustered one answers MapLibre's cluster questions. */
export type MapChiefGLGeoJSONSource = Record<string, unknown> & {
    type: 'geojson';
    setData(data: unknown): MapChiefGLGeoJSONSource;
    getClusterExpansionZoom(clusterId: number): Promise<number>;
    getClusterChildren(clusterId: number): Promise<MapChiefGLFeature[]>;
    getClusterLeaves(clusterId: number, limit?: number, offset?: number): Promise<MapChiefGLFeature[]>;
};

/**
 * The engine map's handle: the package's own API (hosted styles, camera, `load` / `error` / `interact` / `recover`)
 * plus MapLibre's runtime API — sources (GeoJSON with `cluster`), layers, feature state, queries, events, markers,
 * custom layers, controls, interaction handlers, camera methods — with MapLibre's names. Layers and sources may be
 * given in MapLibre's style format. `setStyle` works as MapLibre's: your sources, layers and images are dropped and
 * `style.load` fires again (add them back there); `load` fires once. The map stays one tile session throughout.
 * Not there (MapLibre only): tile URL templates, heatmaps, `fill-pattern`, box zoom, keyboard navigation.
 */
export type MapChiefGLMap = {
    renderer: 'rijwind-gl';
    /** `await map.loaded` → the ms until the first view was drawn; `map.loaded()` → whether it was (MapLibre's). */
    loaded: Promise<number> & (() => boolean);
    isStyleLoaded(): boolean;
    areTilesLoaded(): boolean;
    Marker: new (options?: Record<string, unknown>) => MapChiefGLMarker;
    Popup: new (options?: Record<string, unknown>) => MapChiefGLPopup;
    on(type: string, fn: Listener): MapChiefGLMap;
    on(type: string, layerIds: string | string[], fn: LayerListener): MapChiefGLMap;
    off(type: string, fn: Listener): MapChiefGLMap;
    off(type: string, layerIds: string | string[], fn: LayerListener): MapChiefGLMap;
    once(type: string, fn: Listener): MapChiefGLMap;
    once(type: string, layerIds: string | string[], fn: LayerListener): MapChiefGLMap;
    once(type: string, layerIds?: string | string[]): Promise<MapChiefGLEvent>;
    /** The style in MapLibre's shape (`name` is the hosted style's: 'streets', 'dark', …). */
    getStyle(): {
        version: 8;
        name: MapChiefStyleName;
        language: string | null;
        glyphs: string;
        sprite: string;
        sources: Record<string, Record<string, unknown> & { type: string }>;
        layers: { id: string; type: string; source?: string; 'source-layer'?: string; minzoom?: number; maxzoom?: number }[];
    };
    /** Within Streets/Dark/Grayscale/White/Black (and Satellite/Hybrid) the change is instant;
     *  across them a new map is cross-faded in (at `camera` if given). A hosted `MapStyle` URL works too,
     *  so `setStyle(MapStyle.DARK)` runs on either map `createMap` returns. */
    setStyle(
        name: MapChiefStyleName | MapStyleValue,
        opts?: { language?: string | null; camera?: Partial<Camera>; duration?: number; lightPreset?: MapChiefLight },
    ): Promise<void>;
    /**
     * The light: `'dawn'`, `'day'`, `'dusk'` or `'night'`, on every hosted style (Outdoor at dusk,
     * Satellite at night, …). Eases over `duration` ms (default 1200; 0 = at once). Kept until the next `setStyle`,
     * which shows that style's own light (Dark and Black are `'night'`, the others `'day'`) unless `setStyle` is given a
     * `lightPreset` too. Mapbox's `setConfigProperty('basemap', 'lightPreset', name)` does the same.
     *
     * `'auto'` follows the sun at the map's centre and `'system'` the visitor's dark mode, both across `setStyle`,
     * until you set one of the four (Dark and Black stay `'night'`).
     */
    setLightPreset(name: MapChiefLight, opts?: { duration?: number }): MapChiefGLMap;
    /** The light preset shown (or being eased to): with `'auto'` and `'system'` the one of the moment. Another one
     *  fires `lightpreset`. */
    getLightPreset(): MapChiefLightPreset;
    /** What decides the light: `'auto'`, `'system'`, or `'fixed'` (the style, or the preset you set). */
    getLightMode(): MapChiefLightMode;
    /** Mapbox Standard's names for the light preset: `setConfigProperty('basemap', 'lightPreset', name)` is
     *  `setLightPreset(name)`; other properties are ignored with a warning. */
    setConfigProperty(importId: string, key: string, value: unknown): MapChiefGLMap;
    getConfigProperty(importId: string, key: string): unknown;
    /**
     * MapLibre's vertical field of view, in degrees (default 36.87; clamped to 0.1–150). As in MapLibre the zoom — the
     * scale at the centre — stays, so a narrower field of view moves the camera back along its line of sight. For a
     * longer lens from where the camera stands (a telephoto), raise the zoom with it:
     * `zoom + Math.log2(Math.tan(old / 2) / Math.tan(new / 2))` (angles in radians).
     */
    setVerticalFieldOfView(fov: number): MapChiefGLMap;
    getVerticalFieldOfView(): number;
    /** Where the camera itself is: longitude, latitude and altitude in metres above sea level. */
    cameraPosition(): MapChiefGLCameraPosition;
    /**
     * MapLibre's `queryTerrainElevation`: the terrain's elevation at a place, in metres above sea level (with the
     * terrain's exaggeration), from the finest terrain loaded there; null where no terrain is loaded (out of view).
     */
    queryTerrainElevation(lngLat: LngLatLike): number | null;
    /**
     * Whether the engine moves a camera you placed (default true): one inside the terrain or a building is raised
     * until it clears them, and one whose line of sight to the centre runs into the terrain is moved along it (the
     * zoom changes for a few frames, without an event). `false`: the camera stays exactly where you put it, for an
     * app that keeps its camera clear itself.
     */
    setCameraCollision(on: boolean): MapChiefGLMap;
    getCameraCollision(): boolean;
    /** Style options, e.g. `contours` (contour lines). */
    setOption(name: string, value: boolean | string): void;
    /** The label language, as on the standard map: a code like `'en'`, or `'local'` / null for local names.
     *  Resolves once the labels are redrawn. */
    setLanguage(language: string | null): Promise<void>;
    /** The label language, null for local names. */
    getLanguage(): string | null;
    /**
     * 3D buildings: `false` for none, `true` in the style's own look (textured on Satellite and Hybrid, plain on the
     * others), or `'plain'` / `'textured'`. This and the switches below are kept across `setStyle`, and what you
     * added to the map stays. Trees go along unless you set them yourself. (An options object is `true` here: its
     * `color` is the standard map's.)
     */
    setBuildings(enabled?: MapChiefBuildings): MapChiefGLMap;
    /** What the buildings are on this style: `false`, `'plain'` or `'textured'`. */
    getBuildings(): false | 'plain' | 'textured';
    /** Trees on or off, whatever the buildings are (Satellite and Hybrid have none). */
    setTrees(enabled?: boolean): MapChiefGLMap;
    /** 3D terrain on, `exaggeration` times its height (default 1), or off: flat ground, and no elevation is loaded. */
    setTerrain3D(enabled?: boolean, exaggeration?: number): MapChiefGLMap;
    /** `{ exaggeration }`, or null on flat ground. */
    getTerrain3D(): { exaggeration: number } | null;
    /** Shadows on or off. */
    setShadows(enabled?: boolean): MapChiefGLMap;
    getShadows(): boolean;
    /** The soft shading where walls, trees and ground meet, on or off (phones never draw it). */
    setAmbientOcclusion(enabled?: boolean): MapChiefGLMap;
    getAmbientOcclusion(): boolean;
    /** Street detail on or off (`createMap`'s `streetDetail`), kept across style changes. */
    setStreetDetail(enabled?: boolean): MapChiefGLMap;
    /** The labels on screen now: their text, where, the fonts they are drawn in (`"local"`: the device's, for
     *  Chinese, Japanese and Korean) and the feature they name. For tests and debugging. */
    labels(): {
        layer: string;
        text: string;
        x: number;
        y: number;
        opacity: number;
        fonts: string[];
        glyphs: number[];
        kind: string;
        feature: { id: number | null; name: string | null; lngLat: [number, number] };
    }[];
    /** What the map is doing (frames drawn, GPU memory, …). `text`: glyph ranges fetched and their bytes, labels
     *  waiting for a range (`labelsWaitingForGlyphs`, 0 at rest), labels no font can draw
     *  (`labelsWithoutGlyphs`, with `labelsWithoutGlyphsSample`). For tests and debugging. */
    renderInfo(): Record<string, unknown> & {
        frames: number;
        text: {
            glyphBytes: number;
            glyphRequests: number;
            rangesLoaded: string[];
            rangesMissing: string[];
            localGlyphs: number;
            atlas: [number, number];
            labelsWaitingForGlyphs: number;
            labelsWithoutGlyphs: number;
            labelsWithoutGlyphsSample: string[];
            labelsInUnsupportedScripts: number;
            tilesWaitedForGlyphs: number;
            tilesRebuiltForGlyphs: number;
        };
    };
    setRoute(coords: [number, number][] | null): void;
    getCamera(): Camera;
    jumpTo(c: CameraOptions): MapChiefGLMap;
    /** Resolves when the camera arrived (MapLibre returns the map; `moveend` fires as there). */
    flyTo(o: CameraOptions): Promise<boolean>;
    easeTo(o: CameraOptions): Promise<boolean>;
    stop(): void;
    isMoving(): boolean;
    getCenter(): MapChiefGLLngLat;
    getZoom(): number;
    getBearing(): number;
    getPitch(): number;
    setCenter(c: LngLatLike): MapChiefGLMap;
    setZoom(z: number): MapChiefGLMap;
    setBearing(b: number): MapChiefGLMap;
    setPitch(p: number): MapChiefGLMap;
    getMinZoom(): number;
    getMaxZoom(): number;
    setMinZoom(z?: number | null): MapChiefGLMap;
    setMaxZoom(z?: number | null): MapChiefGLMap;
    getMinPitch(): number;
    getMaxPitch(): number;
    /** The tilt limits in degrees (0 and 85 at most; null for those). `setMaxPitch(0)` keeps the map seen from above. */
    setMinPitch(p?: number | null): MapChiefGLMap;
    setMaxPitch(p?: number | null): MapChiefGLMap;
    zoomTo(zoom: number, o?: CameraOptions): Promise<boolean>;
    zoomIn(o?: CameraOptions): Promise<boolean>;
    zoomOut(o?: CameraOptions): Promise<boolean>;
    panTo(center: LngLatLike, o?: CameraOptions): Promise<boolean>;
    rotateTo(bearing: number, o?: CameraOptions): Promise<boolean>;
    resetNorth(o?: CameraOptions): Promise<boolean>;
    resetNorthPitch(o?: CameraOptions): Promise<boolean>;
    cameraForBounds(
        bounds: LngLatBoundsLike,
        o?: { padding?: PaddingOptions; maxZoom?: number; offset?: Point },
    ): { center: MapChiefGLLngLat; zoom: number; bearing: number } | undefined;
    fitBounds(
        bounds: LngLatBoundsLike,
        o?: CameraOptions & { padding?: PaddingOptions; maxZoom?: number; offset?: Point; linear?: boolean },
    ): Promise<boolean>;
    getBounds(): { getWest(): number; getSouth(): number; getEast(): number; getNorth(): number; toArray(): [[number, number], [number, number]] };
    resize(): MapChiefGLMap;

    // MapLibre's interaction handlers.
    dragPan: MapChiefGLHandler;
    scrollZoom: MapChiefGLHandler;
    dragRotate: MapChiefGLHandler;
    touchZoomRotate: MapChiefGLHandler & { disableRotation(): void; enableRotation(): void };
    touchPitch: MapChiefGLHandler;
    doubleClickZoom: MapChiefGLHandler;
    boxZoom: MapChiefGLHandler;
    keyboard: MapChiefGLHandler;

    /** MapLibre's `addControl`: maplibre-gl's own controls (`NavigationControl`, …) work on the engine map. */
    addControl(control: MapChiefGLControl, position?: ControlPosition): MapChiefGLMap;
    removeControl(control: MapChiefGLControl): MapChiefGLMap;
    hasControl(control: MapChiefGLControl): boolean;
    setPadding(p: { top?: number; bottom?: number; left?: number; right?: number }): void;

    addSource(id: string, source: Record<string, unknown>): MapChiefGLMap;
    removeSource(id: string): MapChiefGLMap;
    getSource(id: string): MapChiefGLGeoJSONSource | (Record<string, unknown> & { setData?(data: unknown): unknown }) | undefined;
    setData(id: string, data: unknown): MapChiefGLMap;
    addLayer(layer: Record<string, unknown> | MapChiefGLCustomLayer, beforeId?: string): MapChiefGLMap;
    removeLayer(id: string): MapChiefGLMap;
    moveLayer(id: string, beforeId?: string): MapChiefGLMap;
    getLayer(id: string): Record<string, unknown> | undefined;
    setPaintProperty(layer: string, name: string, value: unknown): MapChiefGLMap;
    getPaintProperty(layer: string, name: string): unknown;
    setLayoutProperty(layer: string, name: string, value: unknown): MapChiefGLMap;
    getLayoutProperty(layer: string, name: string): unknown;
    setFilter(layer: string, filter: unknown): MapChiefGLMap;
    getFilter(layer: string): unknown;
    /** MapLibre's images for `icon-image`: ImageData, `{ width, height, data }`, an image, bitmap or canvas. */
    addImage(id: string, image: unknown, options?: { pixelRatio?: number; sdf?: boolean }): MapChiefGLMap;
    updateImage(id: string, image: unknown): MapChiefGLMap;
    removeImage(id: string): MapChiefGLMap;
    hasImage(id: string): boolean;
    listImages(): string[];
    /** `{ data }` (an ImageBitmap); with a callback (Mapbox's form) `callback(error, image)`. */
    loadImage(url: string): Promise<{ data: ImageBitmap }>;
    loadImage(url: string, callback: (error: unknown, image?: ImageBitmap) => void): void;
    setLayerZoomRange(layer: string, minzoom: number, maxzoom: number): MapChiefGLMap;
    /** The engine style as edited (the engine's format); `getStyle()` names the hosted style. */
    getEngineStyle(): Record<string, unknown> | undefined;
    triggerRepaint(): MapChiefGLMap;
    setFeatureState(target: { source: string; sourceLayer?: string; id: string | number }, state: Record<string, unknown>): MapChiefGLMap;
    removeFeatureState(target: { source: string; sourceLayer?: string; id?: string | number }, key?: string): MapChiefGLMap;
    getFeatureState(target: { source: string; sourceLayer?: string; id: string | number }): Record<string, unknown>;
    queryRenderedFeatures(
        geometry?: Point | [Point, Point] | { layers?: string[]; filter?: unknown },
        options?: { layers?: string[]; filter?: unknown },
    ): MapChiefGLFeature[];
    /** The screen point of a place (terrain included); x and y are NaN behind the camera. */
    project(lngLat: LngLatLike, altitude?: number): MapChiefGLPoint;
    /** The place on the ground under a screen point, null above the horizon. */
    unproject(point: Point): MapChiefGLLngLat | null;
    getCanvas(): HTMLCanvasElement;
    getCanvasContainer(): HTMLElement;
    getContainer(): HTMLElement;
    attributions(): string[];
    remove(): void;
};

type MapChiefGL = {
    /** The engine's own version (one from `engineUrl` can be another than `RWGL_VERSION`). */
    VERSION?: string;
    supported(): Promise<{ ok: boolean; reason?: string }>;
    createRijwindMap(container: HTMLElement, opts: Record<string, unknown>): Promise<MapChiefGLMap>;
};

/** What `createMap` takes: the standard map's options, and the switches of the 3D map. Each switch has a good default,
 *  works on every hosted style, and has a method to change it later. */
export type CreateMapOptions = Omit<MapChiefMapOptions, 'buildings'> & {
    /** `'auto'` (default): rijwind-gl where it can run, else MapLibre.
     *  `'maplibre'`: always MapLibre. `'rijwind-gl'`: the engine or an error. */
    engine?: 'auto' | 'maplibre' | 'rijwind-gl';
    /** Load the engine from this URL instead of the copy inside this package (e.g. one you host). Advanced: that
     *  copy is not integrity-checked, so only use a URL you control. */
    engineUrl?: string;
    /**
     * A 2D map: no buildings, trees, terrain, shadows or street detail, and no tilt. It loads and keeps far less, and
     * you still get what you ask for beside it (`flat: true, maxPitch: 60`). For a 2D / 3D button, use the methods:
     * `map.setBuildings(false).setTerrain3D(false).setMaxPitch(0)`.
     */
    flat?: boolean;
    /**
     * 3D buildings with their real shapes: `false` for none, `true` in the style's own look (textured on Satellite and
     * Hybrid, plain on the others), or `'plain'` / `'textured'` (windows, doors, and on the satellite styles the photo
     * on the roof). Default: plain, and none on Satellite and Hybrid. An options object tunes the fallback map's, and
     * is `true` here. Later: `map.setBuildings(...)`.
     */
    buildings?: MapChiefBuildings;
    /** Trees, on unless `false` or without buildings; `true` keeps them when `buildings` is `false`. Satellite and
     *  Hybrid have none, nor has the fallback map. Later: `map.setTrees(...)`. */
    trees?: boolean;
    /** 3D terrain: on unless `false` (flat ground, no elevation is loaded); `{ exaggeration: 1.5 }` makes it higher. The
     *  fallback map has it only when you ask for it here. Later: `map.setTerrain3D(...)`. (`terrain`, from the standard
     *  map, is the relief shading drawn on flat ground.) */
    terrain3D?: boolean | { exaggeration?: number };
    /** Shadows of buildings, trees and mountains: on unless `false`. The fallback map has none. Later:
     *  `map.setShadows(...)`. */
    shadows?: boolean;
    /** The soft shading where walls, trees and ground meet: on unless `false`. The fallback map has none. Later:
     *  `map.setAmbientOcclusion(...)`. */
    ambientOcclusion?: boolean;
    /**
     * The light, on any hosted style: `'dawn'`, `'day'`, `'dusk'` or `'night'`; `'auto'` for that of the sun at the
     * map's centre, as it moves; or `'system'` for night when the visitor's device is in dark mode and day otherwise.
     * Default: the style's own (Dark and Black are night maps, also with `'auto'` and `'system'`; the others day). The
     * fallback map has none and shows the style as it is. Later: `map.setLightPreset(...)`.
     */
    lightPreset?: MapChiefLight;
    /** The vertical field of view in degrees (MapLibre's `setVerticalFieldOfView`; default 36.87). Both maps honour
     *  it. */
    fov?: number;
    /** `false`: the engine never moves the camera out of the terrain or out of a blocked line of sight (see
     *  `MapChiefGLMap.setCameraCollision`). */
    cameraCollision?: boolean;
    /** Street detail close up (lane markings, cycle lanes, kerbs, crossings, signs, street furniture), where Map Chief
     *  has it: on unless `false`. The MapLibre fallback has none. Switch it later with `map.setStreetDetail(...)`.
     *  */
    streetDetail?: boolean;
    /** The engine gave up after it was shown (GPU lost for good); `map` is the
     *  MapLibre map that replaced it. Not called with `engine: 'rijwind-gl'`:
     *  then the engine map stays and fires `error` with `fatal: true`. */
    onFallback?: (map: MapChiefMapLibreMap, reason: unknown) => void;
};

export type CreatedMap =
    | { renderer: 'rijwind-gl'; map: MapChiefGLMap }
    | { renderer: 'maplibre'; map: MapChiefMapLibreMap };

/** A feature in an event or query on either map (GeoJSON, plus where it was drawn). */
export type CompatibleFeature = {
    id?: string | number;
    type: 'Feature';
    properties: Record<string, unknown> | null;
    layer: { id: string };
    source: string;
    sourceLayer?: string;
};
/** An event on either map (MapLibre's shape). */
export type CompatibleMapEvent = {
    type: string;
    originalEvent?: Event;
    point?: MapChiefGLPoint;
    lngLat?: MapChiefGLLngLat | null;
};
/** A layer event on either map: `point`, `lngLat` and the `features` hit are set. */
export type CompatibleLayerEvent = CompatibleMapEvent & {
    point: MapChiefGLPoint;
    lngLat: MapChiefGLLngLat;
    features?: CompatibleFeature[];
};
/** Camera options both maps take (padding as a number or all four sides). */
export type CompatibleCameraOptions = {
    center?: [number, number] | { lng: number; lat: number };
    zoom?: number;
    bearing?: number;
    pitch?: number;
    duration?: number;
    animate?: boolean;
    essential?: boolean;
    padding?: number | { top: number; bottom: number; left: number; right: number };
};
type CompatibleListener = (e: CompatibleMapEvent) => void;
type CompatibleLayerListener = (e: CompatibleLayerEvent) => void;

/** A `Popup` on either map (MapLibre's API). */
export type CompatiblePopup = {
    setLngLat(ll: LngLatLike): CompatiblePopup;
    setHTML(html: string): CompatiblePopup;
    setText(text: string): CompatiblePopup;
    setDOMContent(node: Node): CompatiblePopup;
    // `any`: maplibre-gl's own class takes its own Map type; give it the map `createMap` returned.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    addTo(map: any): CompatiblePopup;
    remove(): CompatiblePopup;
    isOpen(): boolean;
    getElement(): HTMLElement;
};
/** A `Marker` on either map (MapLibre's API). */
export type CompatibleMarker = {
    setLngLat(ll: LngLatLike): CompatibleMarker;
    getLngLat(): { lng: number; lat: number } | null;
    // `any`: maplibre-gl's own class takes its own Map type; give it the map `createMap` returned.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    addTo(map: any): CompatibleMarker;
    remove(): CompatibleMarker;
    getElement(): HTMLElement;
    setPopup(popup?: CompatiblePopup | null): CompatibleMarker;
    togglePopup(): CompatibleMarker;
    setDraggable(on: boolean): CompatibleMarker;
    setRotation(deg?: number): CompatibleMarker;
};

/**
 * The MapLibre API both maps `createMap` can return have in common, for code that should run on either without
 * branching on `renderer`: `const map: MapLibreCompatibleMap = (await createMap(o)).map`. (`map` itself is a union,
 * and TypeScript can't call overloaded methods such as `on` on a union.)
 */
export type MapLibreCompatibleMap = {
    Marker: new (options?: Record<string, unknown>) => CompatibleMarker;
    Popup: new (options?: Record<string, unknown>) => CompatiblePopup;
    on(type: string, listener: CompatibleListener): unknown;
    on(type: string, layerIds: string | string[], listener: CompatibleLayerListener): unknown;
    off(type: string, listener: CompatibleListener): unknown;
    off(type: string, layerIds: string | string[], listener: CompatibleLayerListener): unknown;
    once(type: string, listener: CompatibleListener): unknown;
    once(type: string, layerIds: string | string[], listener: CompatibleLayerListener): unknown;
    loaded(): boolean;
    isStyleLoaded(): boolean | void;
    addSource(id: string, source: Record<string, unknown>): unknown;
    removeSource(id: string): unknown;
    /** A style layer (MapLibre's format). Custom layers differ per renderer (WebGL vs WebGPU): narrow on `renderer`. */
    addLayer(layer: Exclude<AddLayerObject, CustomLayerInterface>, beforeId?: string): unknown;
    removeLayer(id: string): unknown;
    moveLayer(id: string, beforeId?: string): unknown;
    setPaintProperty(layer: string, name: string, value: unknown): unknown;
    setLayoutProperty(layer: string, name: string, value: unknown): unknown;
    setFilter(layer: string, filter?: FilterSpecification | null): unknown;
    setLayerZoomRange(layer: string, minzoom: number, maxzoom: number): unknown;
    addImage(id: string, image: ImageData | ImageBitmap | HTMLImageElement, options?: { pixelRatio?: number; sdf?: boolean }): unknown;
    hasImage(id: string): boolean;
    removeImage(id: string): unknown;
    setFeatureState(target: { source: string; sourceLayer?: string; id: string | number }, state: Record<string, unknown>): unknown;
    removeFeatureState(target: { source: string; sourceLayer?: string; id?: string | number }, key?: string): unknown;
    queryRenderedFeatures(geometry?: PointLike | [PointLike, PointLike], options?: { layers?: string[]; filter?: FilterSpecification }): CompatibleFeature[];
    project(lngLat: LngLatLike): MapChiefGLPoint;
    jumpTo(o: Omit<CompatibleCameraOptions, 'duration' | 'animate' | 'essential' | 'padding'>): unknown;
    easeTo(o: CompatibleCameraOptions): unknown;
    flyTo(o: CompatibleCameraOptions & { curve?: number; speed?: number }): unknown;
    fitBounds(bounds: LngLatBoundsLike, o?: Omit<CompatibleCameraOptions, 'center' | 'zoom'> & { maxZoom?: number }): unknown;
    getCenter(): MapChiefGLLngLat;
    getZoom(): number;
    getBearing(): number;
    getPitch(): number;
    setCenter(c: LngLatLike): unknown;
    setZoom(z: number): unknown;
    addControl(control: MapChiefGLControl, position?: ControlPosition): unknown;
    removeControl(control: MapChiefGLControl): unknown;
    resize(): unknown;
    /** A hosted style (`MapStyle.DARK`, …), in the same tile session. */
    setStyle(style: MapStyleValue): unknown;
    /** The light: a preset, `'auto'` or `'system'` (the engine map; nothing on the standard one). */
    setLightPreset(name: MapChiefLight, opts?: { duration?: number }): unknown;
    /** The label language: a code like `'en'`, or `'local'`. */
    setLanguage(language: MapLanguage | null): unknown;
    /** 3D buildings on (`true`, options, or a look the engine map has: `'plain'`, `'textured'`) or off (`false`). */
    setBuildings(enabled?: MapChiefBuildings): unknown;
    /** 3D terrain on or off, `exaggeration` times its height. */
    setTerrain3D(enabled: boolean, exaggeration?: number): unknown;
    /** Trees, shadows and soft shading on or off (the engine map; nothing on the standard one). */
    setTrees(enabled?: boolean): unknown;
    setShadows(enabled?: boolean): unknown;
    setAmbientOcclusion(enabled?: boolean): unknown;
    setMinPitch(p?: number | null): unknown;
    setMaxPitch(p?: number | null): unknown;
    /** Street detail on or off (the engine map; nothing on the standard one). */
    setStreetDetail(enabled?: boolean): unknown;
    getCanvas(): HTMLCanvasElement;
    getContainer(): HTMLElement;
    remove(): void;
};

let enginePromise: Promise<MapChiefGL> | null = null;
/**
 * The engine: by default the installed `@chieftools/mapchief-engine` (the wasm, worker and styles carried in one
 * module), so an app runs exactly the engine its lockfile pins and nothing is fetched as code at runtime. Your
 * bundler puts it in its own chunk, loaded on the first `createMap`.
 * `engineUrl` loads it from a URL instead (e.g. a copy you host); that copy is not integrity-checked.
 */
function loadEngine(url?: string): Promise<MapChiefGL> {
    enginePromise ??= url
        ? import(/* @vite-ignore */ /* webpackIgnore: true */ `${url.replace(/\/?$/, '/')}rijwind-gl.js`)
        : (import('@chieftools/mapchief-engine') as unknown as Promise<MapChiefGL>);
    enginePromise.catch(() => {
        enginePromise = null;
    });
    return enginePromise;
}

/** The standard map and maplibre-gl under it, in a chunk of their own: a browser that runs the engine never downloads
 *  them. */
const loadStandard = () => import('./standard.js');

/**
 * Creates a map with rijwind-gl where the browser has WebGPU, and the
 * MapLibre `Map` everywhere else. See the module docs.
 */
export async function createMap(options: CreateMapOptions): Promise<CreatedMap> {
    const { engine = 'auto', engineUrl, onFallback, ...given } = options;
    const rest = withFlat(given);
    // Checked before either map is made: a bad light preset, field of view or switch is the caller's error on both.
    const view = engineView(rest);
    const features = engineFeatures(rest);
    const maplibre = async (): Promise<CreatedMap> => ({ renderer: 'maplibre', map: (await loadStandard()).standardMap(rest) });
    const blocker = engine === 'maplibre' ? 'engine: maplibre' : engineBlocker(options);
    const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean((navigator as { gpu?: unknown }).gpu);
    if (blocker || !hasGpu) {
        if (engine === 'rijwind-gl') throw new Error(`rijwind-gl: ${blocker ?? 'no WebGPU'}`);
        return maplibre();
    }
    const container =
        typeof rest.container === 'string' ? document.getElementById(rest.container) : rest.container;
    if (!container) throw new Error('Map Chief: container not found');
    // `/tiles/v1/token` with the key, or the caller's own `tokenUrl` (token.ts); throws without either.
    const tokens = engineTokenUrls(
        {
            apiKey: rest.apiKey ?? (config.apiKey || undefined),
            tokenUrl: rest.tokenUrl,
        },
        config.baseUrl,
    );
    // English with a local fallback unless told otherwise, as `new Map()` does.
    const language = rest.language ?? config.language ?? 'en';

    const center = (rest.center ?? [0, 0]) as [number, number] | { lng: number; lat: number };
    const style = STYLE_NAMES[(rest.style as string | undefined) ?? MapStyle.STREETS];
    let light: MapChiefLightMode = followsLight(rest.lightPreset) ? rest.lightPreset : 'fixed';

    let gl: MapChiefGLMap;
    try {
        const pkg = await loadEngine(engineUrl);
        // MapLibre's options the engine honours, as given (see the module docs).
        const passed: Record<string, unknown> = {};
        for (const k of MAPLIBRE_OPTIONS) {
            const v = (rest as Record<string, unknown>)[k];
            if (v !== undefined) passed[k] = v;
        }
        gl = await pkg.createRijwindMap(container, {
            ...passed,
            ...(engineUrl ? { baseUrl: engineUrl } : {}),
            // The engine fetches the token itself: the key rides in the query, or `tokenUrl` is the caller's own. It
            // names the visitor's session, as every other map in this tab does.
            tokenUrl: withSession(withClient(rest, tokens.tokenUrl, clientName('engine', pkg.VERSION))),
            style,
            language: engineLanguage(language),
            center: Array.isArray(center) ? center : [center.lng, center.lat],
            zoom: rest.zoom ?? 0,
            bearing: rest.bearing ?? 0,
            pitch: rest.pitch ?? 0,
            cooperativeGestures: Boolean(rest.cooperativeGestures),
            ...features,
            // Field of view, light preset, camera collision.
            ...view,
            ...(light === 'fixed' ? {} : { lightPreset: lightFor(light, style, center) }),
        });
    } catch (err) {
        if (engine === 'rijwind-gl') throw err;
        return maplibre();
    }
    // The credit's dark chip on a dark map, as on the standard one (style.css): Dark and Black, and any other at night.
    const chip = () => container.classList.toggle('rijwind-dark', gl.getLightPreset() === 'night');
    chip();
    gl.on('lightpreset', chip);

    // The light that follows the sun or the visitor.
    const setLightPreset = gl.setLightPreset.bind(gl);
    const follow = (opts?: { duration?: number }) => {
        if (light === 'fixed') return;
        const preset = lightFor(light, gl.getStyle().name, gl.getCenter());
        if (preset !== gl.getLightPreset()) setLightPreset(preset, opts);
    };
    let stopWatching: (() => void) | null = null;
    const setLight = (mode: MapChiefLightMode) => {
        light = mode;
        stopWatching?.();
        stopWatching = mode === 'fixed' ? null : watchLight(gl, () => follow());
    };
    setLight(light);
    // (`bounds` may have put the centre somewhere else.)
    follow({ duration: 0 });
    gl.on('remove', () => setLight('fixed'));
    gl.getLightMode = () => light;
    gl.setLightPreset = (name, opts) => {
        if (!followsLight(name)) {
            setLightPreset(name, opts);
            setLight('fixed');
            return gl;
        }
        setLight(name);
        follow(opts);
        return gl;
    };

    const setStyle = gl.setStyle.bind(gl);
    gl.setStyle = (name, opts) => {
        const engineName = engineStyleName(name);
        const asked = opts?.lightPreset;
        if (asked) setLight(followsLight(asked) ? asked : 'fixed');
        if (light === 'fixed') return setStyle(engineName, opts);
        return setStyle(engineName, { ...opts, lightPreset: lightFor(light, engineName, opts?.camera?.center ?? gl.getCenter()) });
    };
    // The standard map's switches, on the engine map (so code runs on either map). The language keeps the light.
    gl.setLanguage = (lang) => setStyle(gl.getStyle().name, { language: engineLanguage(lang), lightPreset: gl.getLightPreset() });
    gl.getLanguage = () => gl.getStyle().language ?? null;
    const setBuildings = gl.setBuildings.bind(gl);
    gl.setBuildings = (enabled = true) => setBuildings(engineBuildings(enabled));
    gl.setStreetDetail = (enabled = true) => {
        gl.setOption('streetDetail', enabled !== false);
        return gl;
    };
    let removed = false;
    gl.on('remove', () => {
        removed = true;
    });
    let replacing = false;
    gl.on('error', (e) => {
        // `engine: 'rijwind-gl'` asked for the engine or nothing: no late swap either; the `error` event is the signal.
        if (!e.fatal || engine === 'rijwind-gl' || replacing) return;
        replacing = true;
        loadStandard().then(
            ({ standardMap }) => {
                // The page took the map away while MapLibre was loading: nothing to replace.
                if (removed) return;
                const cam = (() => {
                    try {
                        // (Not `elevation`: MapLibre takes that as the centre's height above sea level, and its map has
                        // no terrain to stand on.)
                        const { elevation: _elevation, ...c } = gl.getCamera();
                        return { ...c, fov: gl.getVerticalFieldOfView() };
                    } catch {
                        return null;
                    }
                })();
                gl.remove();
                const map = standardMap({ ...rest, ...(cam ?? {}) });
                onFallback?.(map, e.error);
            },
            (err: unknown) => {
                replacing = false;
                console.error('Map Chief: the standard map could not be loaded', err);
            },
        );
    });
    return { renderer: 'rijwind-gl', map: gl };
}

// The names these types had in `@rijwind/sdk`, so code that moves over only changes its imports.
/** @deprecated Use `MapChiefStyleName`. */
export type RijwindStyleName = MapChiefStyleName;
/** @deprecated Use `MapChiefGLCamera`. */
export type RijwindGLCamera = MapChiefGLCamera;
/** @deprecated Use `MapChiefGLCameraPosition`. */
export type RijwindGLCameraPosition = MapChiefGLCameraPosition;
/** @deprecated Use `MapChiefGLPoint`. */
export type RijwindGLPoint = MapChiefGLPoint;
/** @deprecated Use `MapChiefGLLngLat`. */
export type RijwindGLLngLat = MapChiefGLLngLat;
/** @deprecated Use `MapChiefGLHandler`. */
export type RijwindGLHandler = MapChiefGLHandler;
/** @deprecated Use `MapChiefGLControl`. */
export type RijwindGLControl = MapChiefGLControl;
/** @deprecated Use `MapChiefGLFeature`. */
export type RijwindGLFeature = MapChiefGLFeature;
/** @deprecated Use `MapChiefGLEvent`. */
export type RijwindGLEvent = MapChiefGLEvent;
/** @deprecated Use `MapChiefGLMarker`. */
export type RijwindGLMarker = MapChiefGLMarker;
/** @deprecated Use `MapChiefGLPopup`. */
export type RijwindGLPopup = MapChiefGLPopup;
/** @deprecated Use `MapChiefGLCustomLayer`. */
export type RijwindGLCustomLayer = MapChiefGLCustomLayer;
/** @deprecated Use `MapChiefGLLayerEvent`. */
export type RijwindGLLayerEvent = MapChiefGLLayerEvent;
/** @deprecated Use `MapChiefGLGeoJSONSource`. */
export type RijwindGLGeoJSONSource = MapChiefGLGeoJSONSource;
/** @deprecated Use `MapChiefGLMap`. */
export type RijwindGLMap = MapChiefGLMap;
/** @deprecated Use `MapChiefMapLibreMap`. */
export type RijwindMapLibreMap = MapChiefMapLibreMap;
/** @deprecated Use `MapChiefLightPreset`. */
export type RijwindLightPreset = MapChiefLightPreset;
