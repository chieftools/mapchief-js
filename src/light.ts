/**
 * The light that follows the sun or the visitor: which light preset fits a place and a moment, and what keeps the map
 * at it. Free of the engine and maplibre-gl, so it is tested as it is.
 */
import type { MapChiefLightPreset, MapChiefStyleName } from './gl.js';

/**
 * What decides the light. `'auto'`: the sun, at the map's centre, now. `'system'`: the visitor's light or dark mode.
 * `'fixed'`: the style, or the preset you set.
 */
export type MapChiefLightMode = 'auto' | 'system' | 'fixed';

const RAD = Math.PI / 180;

/** Above this the sun gives daylight; from here to the same below the horizon is dawn or dusk, further down night. */
const DAYLIGHT = 6;

/** The sun's height above the horizon in degrees (below it: negative), and whether it is before noon there. Good to
 *  about half a degree, for this century. */
export function sunPosition([lng, lat]: [number, number], date: Date): { altitude: number; rising: boolean } {
    // Days since 2000-01-01 12:00 UTC, and the sun's place among the stars from it (the Astronomical Almanac's
    // low-precision formulas).
    const d = date.getTime() / 86_400_000 - 10_957.5;
    const anomaly = (357.529 + 0.98560028 * d) * RAD;
    const longitude = (280.459 + 0.98564736 * d + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * RAD;
    const tilt = (23.439 - 0.00000036 * d) * RAD;
    const ascension = Math.atan2(Math.cos(tilt) * Math.sin(longitude), Math.cos(longitude));
    const declination = Math.asin(Math.sin(tilt) * Math.sin(longitude));
    // How far the sun is past its highest point here: negative in the morning.
    const hour = (280.46061837 + 360.98564736629 * d + lng) * RAD - ascension;
    const altitude = Math.asin(
        Math.sin(lat * RAD) * Math.sin(declination) + Math.cos(lat * RAD) * Math.cos(declination) * Math.cos(hour),
    );
    return { altitude: altitude / RAD, rising: Math.sin(hour) < 0 };
}

/**
 * The light preset for the sun at a place (`[lng, lat]` or `{ lng, lat }`), now or at `date`: `'day'` or `'night'`, and
 * `'dawn'` or `'dusk'` while the sun is within 6° of the horizon. For a map that follows it by itself, use
 * `lightPreset: 'auto'`; this is for combining it with something of your own.
 */
export function sunLightPreset(lngLat: [number, number] | { lng: number; lat: number }, date: Date = new Date()): MapChiefLightPreset {
    const { altitude, rising } = sunPosition(Array.isArray(lngLat) ? lngLat : [lngLat.lng, lngLat.lat], date);
    if (altitude > DAYLIGHT) return 'day';
    if (altitude < -DAYLIGHT) return 'night';
    return rising ? 'dawn' : 'dusk';
}

/** Whether the visitor's device is set to dark mode. */
const darkMode = (): MediaQueryList | null =>
    typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;

/** The preset for a mode, on a style: Dark and Black are night maps, whatever the hour. */
export function lightFor(
    mode: 'auto' | 'system',
    style: MapChiefStyleName,
    center: [number, number] | { lng: number; lat: number },
): MapChiefLightPreset {
    if (style === 'dark' || style === 'black') return 'night';
    if (mode === 'system') return darkMode()?.matches ? 'night' : 'day';
    return sunLightPreset(center);
}

/** Calls `update` whenever the light may have to change: the map moved, a minute went by, the page is looked at again,
 *  the visitor switched to or from dark mode. Returns what stops it. */
export function watchLight(map: { on(type: string, fn: () => void): unknown; off(type: string, fn: () => void): unknown }, update: () => void): () => void {
    const seen = () => {
        if (!document.hidden) update();
    };
    const dark = darkMode();
    const minute = setInterval(seen, 60_000);
    map.on('moveend', update);
    document.addEventListener('visibilitychange', seen);
    dark?.addEventListener('change', update);
    return () => {
        clearInterval(minute);
        map.off('moveend', update);
        document.removeEventListener('visibilitychange', seen);
        dark?.removeEventListener('change', update);
    };
}
