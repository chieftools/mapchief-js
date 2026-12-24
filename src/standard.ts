/**
 * The standard map `createMap()` (gl.ts) falls back to. Only ever loaded with
 * `import()`: this module is what pulls in maplibre-gl there.
 */

import { Marker as MaplibreMarker, Popup as MaplibrePopup } from 'maplibre-gl';
import { Map, type MapChiefMapOptions } from './map.js';

/**
 * The standard map `createMap` falls back to: `Map` from `@chieftools/mapchief`, with maplibre-gl's `Marker` and `Popup`
 * classes on it — so `new map.Marker()` / `new map.Popup()` work whichever map you got.
 */
export type MapChiefMapLibreMap = Map & {
    Marker: typeof MaplibreMarker;
    Popup: typeof MaplibrePopup;
    /** Does nothing here: the standard map has no street detail. There so code runs on either map. */
    setStreetDetail(enabled?: boolean): MapChiefMapLibreMap;
};

/** The standard map, with maplibre-gl's `Marker` / `Popup` on it as the engine map has its own. The engine-only
 *  options stay off it; `fov` is MapLibre's own field of view. */
export function standardMap(
    options: MapChiefMapOptions & { fov?: number; lightPreset?: string; cameraCollision?: boolean; streetDetail?: boolean },
): MapChiefMapLibreMap {
    const { fov, lightPreset: _light, cameraCollision: _collision, streetDetail: _street, ...rest } = options;
    const map: MapChiefMapLibreMap = Object.assign(new Map(rest), {
        Marker: MaplibreMarker,
        Popup: MaplibrePopup,
        setStreetDetail: () => map,
    });
    if (fov !== undefined) map.setVerticalFieldOfView(fov);
    return map;
}
