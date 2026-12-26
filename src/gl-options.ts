/**
 * The parts of `createMap` that decide and translate, kept free of the DOM and of maplibre-gl so they can be tested
 * as they are: which options need MapLibre, and what the engine is handed.
 */
import { MapStyle } from './style.js';
import type { BuildingsOptions } from './buildings.js';
import type { CreateMapOptions, MapChiefStyleName } from './gl.js';

/** Hosted `MapStyle` URL → the name the engine knows it by. */
export const STYLE_NAMES: Record<string, MapChiefStyleName> = {
    [MapStyle.STREETS]: 'streets',
    [MapStyle.DARK]: 'dark',
    [MapStyle.GRAYSCALE]: 'grayscale',
    [MapStyle.WHITE]: 'white',
    [MapStyle.BLACK]: 'black',
    [MapStyle.OUTDOOR]: 'outdoor',
    [MapStyle.SATELLITE]: 'satellite',
    [MapStyle.HYBRID]: 'hybrid',
};

/** The engine's name for a style given as a hosted `MapStyle` URL or as a name (`setStyle` takes either). */
export function engineStyleName(style: MapChiefStyleName | string): MapChiefStyleName {
    return STYLE_NAMES[style] ?? (style as MapChiefStyleName);
}

/** The engine's label language for the standard map's `language`: a code, or null for local names. */
export function engineLanguage(language: string | null | undefined): string | null {
    return !language || language === 'local' ? null : language;
}

/** MapLibre map options passed on to the engine as they are. */
export const MAPLIBRE_OPTIONS = [
    'bounds',
    'fitBoundsOptions',
    'minZoom',
    'maxZoom',
    'minPitch',
    'maxPitch',
    'interactive',
    'dragPan',
    'scrollZoom',
    'dragRotate',
    'pitchWithRotate',
    'touchZoomRotate',
    'touchPitch',
    'doubleClickZoom',
    'attributionControl',
    'locale',
    'localIdeographFontFamily',
] as const;

/** Why these options need MapLibre, or null when the engine can draw them. */
export function engineBlocker(o: CreateMapOptions): string | null {
    const style = o.style ?? MapStyle.STREETS;
    if (typeof style !== 'string' || !STYLE_NAMES[style]) return 'custom style';
    // MapLibre (and Mapbox) options the engine would ignore: the map they ask for is MapLibre's.
    const x = o as Record<string, unknown>;
    if (x.hash) return 'hash';
    if (x.maxBounds) return 'maxBounds';
    if (x.transformRequest) return 'transformRequest';
    const projection = x.projection as string | { type?: string; name?: string } | undefined;
    const projectionName = typeof projection === 'string' ? projection : (projection?.type ?? projection?.name);
    if (projectionName && projectionName !== 'mercator') return 'projection';
    return null;
}

/**
 * What `buildings` can be on the 3D map: off, on in the style's own look, `'plain'` (one colour) or `'textured'`
 * (windows and doors, and on the satellite styles the photo on the roof). An options object is the standard map's.
 */
export type MapChiefBuildings = boolean | 'plain' | 'textured' | BuildingsOptions;

/** The parts of the map `createMap` can switch (see `CreateMapOptions`). */
export type FeatureOptions = Pick<
    CreateMapOptions,
    | 'flat'
    | 'buildings'
    | 'trees'
    | 'terrain3D'
    | 'terrain'
    | 'contours'
    | 'shadows'
    | 'ambientOcclusion'
    | 'streetDetail'
    | 'maxPitch'
>;

/** What `flat: true` stands for. */
const FLAT = {
    buildings: false,
    trees: false,
    terrain3D: false,
    shadows: false,
    ambientOcclusion: false,
    streetDetail: false,
    maxPitch: 0,
} as const satisfies FeatureOptions;

/** The options with `flat` written out: it sets what the caller didn't. */
export function withFlat<T extends FeatureOptions>(o: T): Omit<T & FeatureOptions, 'flat'> {
    const { flat, ...rest } = o;
    if (!flat) return rest;
    const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    return { ...rest, ...FLAT, ...given } as Omit<T & FeatureOptions, 'flat'>;
}

/** `buildings` as the engine takes it: its buildings have their own colours, so an options object is just "on". */
export function engineBuildings(buildings: MapChiefBuildings): boolean | 'plain' | 'textured' {
    if (typeof buildings === 'object' && buildings) return true;
    if (typeof buildings === 'boolean' || buildings === 'plain' || buildings === 'textured') return buildings;
    throw new Error(`buildings: true, false, 'plain', 'textured' or an options object, not ${String(buildings)}`);
}

/** The height of `terrain3D` as given: `{ exaggeration }`, 1 without. */
export function terrainExaggeration(terrain3D: CreateMapOptions['terrain3D']): number {
    const e = (typeof terrain3D === 'object' ? terrain3D?.exaggeration : undefined) ?? 1;
    if (typeof e !== 'number' || !(e > 0 && e <= 10)) {
        throw new Error(`terrain3D: an exaggeration above 0, up to 10, not ${String(e)}`);
    }
    return e;
}

/**
 * The switches as the engine takes them, only those the caller set: the rest is as the style has it. Throws on a value
 * neither map can show.
 */
export function engineFeatures(o: Omit<FeatureOptions, 'flat'>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (o.buildings !== undefined) out.buildings = engineBuildings(o.buildings);
    if (o.terrain3D !== undefined) out.terrain3D = o.terrain3D && { exaggeration: terrainExaggeration(o.terrain3D) };
    // (On the standard map `terrain` is the relief shading; the engine calls it what it is.)
    if (o.terrain !== undefined) out.hillshade = o.terrain;
    for (const k of ['trees', 'shadows', 'ambientOcclusion'] as const) if (o[k] !== undefined) out[k] = o[k];
    out.options = {
        ...(o.contours === undefined ? {} : { contours: o.contours }),
        ...(o.streetDetail === undefined ? {} : { streetDetail: o.streetDetail }),
    };
    return out;
}

/** The light presets every hosted style has on the engine map. */
export const LIGHT_PRESETS = ['dawn', 'day', 'dusk', 'night'] as const;
export type MapChiefLightPreset = (typeof LIGHT_PRESETS)[number];
/** A light preset, or what picks one: `'auto'` the sun at the map's centre, `'system'` the visitor's dark mode. */
export type MapChiefLight = MapChiefLightPreset | 'auto' | 'system';

/** Whether the light follows something instead of standing still. */
export function followsLight(light: unknown): light is 'auto' | 'system' {
    return light === 'auto' || light === 'system';
}

/** MapLibre's range for the vertical field of view, in degrees (`setVerticalFieldOfView` clamps to it). */
export const FOV_RANGE: readonly [number, number] = [0.1, 150];
/** MapLibre's (and the engine's) default vertical field of view, in degrees: atan(3/4), ≈ 36.87. */
export const DEFAULT_FOV = (Math.atan(0.75) * 180) / Math.PI;

/**
 * The view options as the engine takes them: `fov` (degrees, MapLibre's range), `lightPreset` and `cameraCollision`.
 * A light that follows (`'auto'`, `'system'`) is left out: `createMap` works out where it starts.
 * Throws on a light preset no hosted style has, or a field of view that is not a number.
 */
export function engineView(o: { fov?: number; lightPreset?: string; cameraCollision?: boolean }): {
    fov?: number;
    lightPreset?: MapChiefLightPreset;
    cameraCollision?: boolean;
} {
    const out: { fov?: number; lightPreset?: MapChiefLightPreset; cameraCollision?: boolean } = {};
    if (o.fov !== undefined) {
        if (typeof o.fov !== 'number' || !Number.isFinite(o.fov)) throw new Error(`fov: a number of degrees, not ${String(o.fov)}`);
        out.fov = Math.min(FOV_RANGE[1], Math.max(FOV_RANGE[0], o.fov));
    }
    if (o.lightPreset !== undefined && !followsLight(o.lightPreset)) {
        if (!(LIGHT_PRESETS as readonly string[]).includes(o.lightPreset)) {
            throw new Error(`lightPreset: one of ${LIGHT_PRESETS.join(', ')}, auto, system, not ${String(o.lightPreset)}`);
        }
        out.lightPreset = o.lightPreset as MapChiefLightPreset;
    }
    if (o.cameraCollision !== undefined) out.cameraCollision = Boolean(o.cameraCollision);
    return out;
}
