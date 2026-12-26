/**
 * The standard map `createMap()` (gl.ts) falls back to. Only ever loaded with
 * `import()`: this module is what pulls in maplibre-gl there.
 */

import { Marker as MaplibreMarker, Popup as MaplibrePopup } from 'maplibre-gl';
import type { BuildingsOptions } from './buildings.js';
import type { CreateMapOptions } from './gl.js';
import { terrainExaggeration, type MapChiefBuildings } from './gl-options.js';
import { Map } from './map.js';

/**
 * The standard map `createMap` falls back to: `Map` from `@chieftools/mapchief`, with maplibre-gl's `Marker` and `Popup`
 * classes on it — so `new map.Marker()` / `new map.Popup()` work whichever map you got. The engine map's switches are
 * there too, so code runs on either; those for what this map doesn't draw do nothing.
 */
export type MapChiefMapLibreMap = Map & {
    Marker: typeof MaplibreMarker;
    Popup: typeof MaplibrePopup;
    /** As `Map.setBuildings`; `'plain'` and `'textured'`, the engine map's looks, are `true` here. */
    setBuildings(enabled?: MapChiefBuildings): MapChiefMapLibreMap;
    /** Does nothing here: the standard map has no street detail. */
    setStreetDetail(enabled?: boolean): MapChiefMapLibreMap;
    /** Does nothing here: the standard map has no trees. */
    setTrees(enabled?: boolean): MapChiefMapLibreMap;
    /** Does nothing here: the standard map has no shadows. */
    setShadows(enabled?: boolean): MapChiefMapLibreMap;
    /** Does nothing here: the standard map has no such shading. */
    setAmbientOcclusion(enabled?: boolean): MapChiefMapLibreMap;
    /** Does nothing here: the standard map shows the style as it is. */
    setLightPreset(name: string, opts?: { duration?: number }): MapChiefMapLibreMap;
};

/** `buildings` as `Map` takes it: it has one look, the plain one. */
const plain = (b: MapChiefBuildings): boolean | BuildingsOptions => (typeof b === 'string' ? true : b);

/** The standard map, with maplibre-gl's `Marker` / `Popup` on it as the engine map has its own. The engine-only
 *  options stay off it; `fov` is MapLibre's own field of view. */
export function standardMap(options: Omit<CreateMapOptions, 'engine' | 'engineUrl' | 'onFallback' | 'flat'>): MapChiefMapLibreMap {
    const {
        fov,
        buildings,
        terrain3D,
        lightPreset: _light,
        cameraCollision: _collision,
        streetDetail: _street,
        trees: _trees,
        shadows: _shadows,
        ambientOcclusion: _occlusion,
        ...rest
    } = options;
    const made = new Map({ ...rest, ...(buildings === undefined ? {} : { buildings: plain(buildings) }) });
    const setBuildings = made.setBuildings.bind(made);
    const setTerrain3D = made.setTerrain3D.bind(made);
    const nothing = () => map;
    // Terrain as asked for, back on every style (MapLibre's `setStyle` takes it away; the engine map keeps it).
    let terrain: number | null = terrain3D ? terrainExaggeration(terrain3D) : null;
    const map: MapChiefMapLibreMap = Object.assign(made, {
        Marker: MaplibreMarker,
        Popup: MaplibrePopup,
        setBuildings(enabled: MapChiefBuildings = true) {
            setBuildings(plain(enabled));
            return map;
        },
        setTerrain3D(enabled: boolean, exaggeration = 1.2) {
            terrain = enabled ? exaggeration : null;
            setTerrain3D(enabled, exaggeration);
            return map;
        },
        setStreetDetail: nothing,
        setTrees: nothing,
        setShadows: nothing,
        setAmbientOcclusion: nothing,
        setLightPreset: nothing,
    }) as unknown as MapChiefMapLibreMap;
    made.on('style.load', () => {
        if (terrain !== null) setTerrain3D(true, terrain);
    });
    if (fov !== undefined) map.setVerticalFieldOfView(fov);
    return map;
}
