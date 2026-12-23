/**
 * The parts of `createMap` that decide and translate, kept free of the DOM and of maplibre-gl so they can be tested
 * as they are: which options need MapLibre, and what the engine is handed.
 */
import { MapStyle } from './style.js';
import type { TrafficOptions } from './traffic.js';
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
    if (x.minPitch !== undefined || x.maxPitch !== undefined) return 'pitch limits';
    if (x.transformRequest) return 'transformRequest';
    const projection = x.projection as string | { type?: string; name?: string } | undefined;
    const projectionName = typeof projection === 'string' ? projection : (projection?.type ?? projection?.name);
    if (projectionName && projectionName !== 'mercator') return 'projection';
    return null;
}

/**
 * The `traffic` option as the engine takes it: nothing when it is off, else `{ traffic: true | TrafficOptions }`
 * (`flow`, `incidents`, `countries`, `pollIntervalMs` mean what they mean on `Map`).
 */
export function engineTraffic(traffic: boolean | TrafficOptions | undefined): { traffic?: true | TrafficOptions } {
    if (!traffic) return {};
    return { traffic: traffic === true ? true : { ...traffic } };
}

/**
 * The engine's style options for what the caller switched off: 3D buildings (`buildings: false`) and street detail
 * (`streetDetail: false`). Both are on otherwise.
 */
export function engineOptions(o: { buildings?: unknown; streetDetail?: boolean }): Record<string, boolean> {
    return {
        ...(o.buildings === false ? { objects3d: false } : {}),
        ...(o.streetDetail === false ? { streetDetail: false } : {}),
    };
}

/** The light presets every hosted style has on the engine map. */
export const LIGHT_PRESETS = ['dawn', 'day', 'dusk', 'night'] as const;
export type MapChiefLightPreset = (typeof LIGHT_PRESETS)[number];

/** MapLibre's range for the vertical field of view, in degrees (`setVerticalFieldOfView` clamps to it). */
export const FOV_RANGE: readonly [number, number] = [0.1, 150];
/** MapLibre's (and the engine's) default vertical field of view, in degrees: atan(3/4), ≈ 36.87. */
export const DEFAULT_FOV = (Math.atan(0.75) * 180) / Math.PI;

/**
 * The view options as the engine takes them: `fov` (degrees, MapLibre's range), `lightPreset` and `cameraCollision`.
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
    if (o.lightPreset !== undefined) {
        if (!(LIGHT_PRESETS as readonly string[]).includes(o.lightPreset)) {
            throw new Error(`lightPreset: one of ${LIGHT_PRESETS.join(', ')}, not ${String(o.lightPreset)}`);
        }
        out.lightPreset = o.lightPreset as MapChiefLightPreset;
    }
    if (o.cameraCollision !== undefined) out.cameraCollision = Boolean(o.cameraCollision);
    return out;
}
