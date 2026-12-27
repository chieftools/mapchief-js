/**
 * Ready-made basemap styles and style loading.
 *
 * `MapStyle` values are plain URLs, so referencing one pulls in no map
 * library — only the `Map` class does. Pass a `MapStyle`, your own style
 * URL, or a full MapLibre style object to `new Map({ style })`.
 */
import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import type { BuildingsOptions } from './buildings.js';

const STYLE_HOST = 'https://map.chief.app/styles';

/** Source id for the terrain (raster-dem) archive injected by `injectTerrain`.
 *  `Map.setTerrain3D` references it when enabling 3D terrain. */
export const TERRAIN_SOURCE = 'mapchief-terrain';

/**
 * Ready-made hosted styles.
 *
 * `STREETS` is the default vector basemap; `LIGHT` / `DARK` / `GRAYSCALE` /
 * `WHITE` / `BLACK` are its colour variants (`STREETS` === `LIGHT`). Together
 * they form the **Streets** style family — one tileset (`streets`), five paint
 * schemes.
 *
 * `OUTDOOR` adds shaded relief (hillshade) + elevation **contour lines** on
 * top of Streets — built for cycling / hiking / outdoor maps. When you pass it
 * to `new Map`, the SDK turns on the terrain and contour layers for you (the
 * contours are generated in the browser from elevation data; see
 * `src/contours.ts`). Contours are part of the same map session, so they add
 * no extra quota cost.
 */
export const MapStyle = {
    /** Default vector basemap — the light Streets variant. */
    STREETS: `${STYLE_HOST}/light.json`,
    LIGHT: `${STYLE_HOST}/light.json`,
    DARK: `${STYLE_HOST}/dark.json`,
    GRAYSCALE: `${STYLE_HOST}/grayscale.json`,
    WHITE: `${STYLE_HOST}/white.json`,
    BLACK: `${STYLE_HOST}/black.json`,
    /** Streets + hillshade + contour lines (outdoor / topographic). */
    OUTDOOR: `${STYLE_HOST}/outdoor.json`,
    /** Satellite imagery (global mosaic + high-resolution NL aerial). */
    SATELLITE: `${STYLE_HOST}/satellite.json`,
    /** Satellite imagery with roads, boundaries and labels on top. */
    HYBRID: `${STYLE_HOST}/hybrid.json`,
} as const;

export type MapStyleValue = (typeof MapStyle)[keyof typeof MapStyle];

/** A style passed to `new Map`: a hosted theme, any style URL, or an object. */
export type StyleInput = MapStyleValue | (string & {}) | StyleSpecification;

/**
 * Resolve a `StyleInput` to a concrete MapLibre style object with the tile
 * source pointed at the session's archive key. A string is fetched and
 * `{{TILE_URL}}`-substituted; an object is substituted in place. `extra` maps
 * further placeholder names to values (the Satellite/Hybrid styles carry
 * `{{SATELLITE_URL}}` / `{{SATELLITE_BASE_URL}}` / `{{SATELLITE_OCEAN_URL}}` /
 * `{{SATELLITE_NL_URL}}`).
 */
export async function resolveStyle(
    style: StyleInput,
    archiveKey: string,
    fetchImpl: typeof fetch,
    extra?: Record<string, string>,
): Promise<StyleSpecification> {
    let text: string;
    if (typeof style === 'string') {
        const res = await fetchImpl(style);
        if (!res.ok) {
            throw new Error(`failed to load style ${style}: ${res.status}`);
        }
        text = await res.text();
    } else {
        text = JSON.stringify(style);
    }
    text = text.replaceAll('{{TILE_URL}}', archiveKey);
    for (const [name, value] of Object.entries(extra ?? {})) {
        text = text.replaceAll(`{{${name}}}`, value);
    }
    return JSON.parse(text) as StyleSpecification;
}

/**
 * Add the terrain (raster-dem) source to a resolved style, and optionally a
 * hillshade layer for 2D shaded relief. The source itself fetches no tiles
 * until something references it (the hillshade layer, or `setTerrain3D`), so
 * injecting it is free. Mutates and returns `style`.
 */
export function injectTerrain(
    style: StyleSpecification,
    terrainArchiveKey: string,
    options: { hillshade: boolean },
): StyleSpecification {
    style.sources[TERRAIN_SOURCE] = {
        type: 'raster-dem',
        url: `pmtiles://${terrainArchiveKey}`,
        tileSize: 512,
        encoding: 'terrarium',
        maxzoom: 12,
        // Data-source credit required by the terrain providers' licenses.
        attribution: '<a href="https://mapterhorn.com/attribution" target="_blank">© Mapterhorn</a>',
    };
    if (options.hillshade) {
        // Above the opaque fill layers (which would bury it), below the first
        // line/symbol layer so roads + labels stay on top.
        const firstOverlay = style.layers.findIndex(
            (l) => l.type === 'line' || l.type === 'symbol',
        );
        const at = firstOverlay >= 0 ? firstOverlay : style.layers.length;
        const hillshade: LayerSpecification = {
            id: 'mapchief-hillshade',
            type: 'hillshade',
            source: TERRAIN_SOURCE,
            paint: { 'hillshade-exaggeration': 0.5 },
        };
        style.layers.splice(at, 0, hillshade);
    }
    return style;
}

/** Minimal valid style used to boot the map before the real style loads. */
export const BOOTSTRAP_STYLE: StyleSpecification = {
    version: 8,
    sources: {},
    layers: [],
};

/** One satellite / aerial archive of the tile session (the token response's
 *  `imagery[]`, without its signed URL). */
export type ImageryEntry = {
    id: string;
    country: string | null;
    region?: string | null;
    /** `base` | `mosaic` | `ocean` | `aerial` — its place in the stack. */
    role: string | null;
    minzoom: number | null;
    maxzoom: number | null;
    bounds: [number, number, number, number] | null;
    /** Required credit, an HTML snippet for the source attribution. */
    attribution: string | null;
};

/** Archives the hosted Satellite / Hybrid styles already carry (through
 *  their `{{SATELLITE_*_URL}}` placeholders). */
const HOSTED_IMAGERY = new Set([
    'satellite-global',
    'satellite-base',
    'satellite-ocean',
    'satellite-nl',
    'satellite-nl-bes',
]);

/**
 * Add the session's `aerial` imagery archives that the hosted Satellite /
 * Hybrid style doesn't name — countries covered after this style was
 * published — as raster layers right above the existing imagery (below the
 * vector overlay), each with its own credit and the same half-zoom cross-fade
 * the built-in country layers use. `imagery` is already ordered bottom → top.
 * A style without imagery layers, or a session without `imagery[]`, is left
 * untouched. Mutates and returns `style`.
 */
export function injectImagery(
    style: StyleSpecification,
    imagery: ImageryEntry[],
    archiveKey: (id: string) => string,
): StyleSpecification {
    const extra = imagery.filter((e) => e.role === 'aerial' && !HOSTED_IMAGERY.has(e.id));
    let lastRaster = -1;
    style.layers.forEach((layer, i) => {
        if (layer.type === 'raster') lastRaster = i;
    });
    if (extra.length === 0 || lastRaster < 0) return style;

    const layers: LayerSpecification[] = [];
    for (const entry of extra) {
        const source = `mapchief-${entry.id}`;
        if (style.sources[source]) continue;
        style.sources[source] = {
            type: 'raster',
            url: `pmtiles://${archiveKey(entry.id)}`,
            tileSize: 256,
            ...(entry.attribution ? { attribution: entry.attribution } : {}),
        };
        const from = entry.minzoom ?? 0;
        layers.push({
            id: entry.id,
            type: 'raster',
            source,
            ...(from > 0
                ? {
                      minzoom: from,
                      paint: {
                          'raster-opacity': ['interpolate', ['linear'], ['zoom'], from, 0, from + 0.5, 1],
                      },
                  }
                : {}),
        } as LayerSpecification);
    }
    style.layers.splice(lastRaster + 1, 0, ...layers);
    return style;
}

/** Default building colour per built-in theme — light greys on the light
 *  themes, a lifted charcoal on the dark ones so roofs still read. */
export function defaultBuildingsColor(style: StyleInput): string {
    if (style === MapStyle.DARK || style === MapStyle.BLACK) return '#3a3f47';
    if (style === MapStyle.GRAYSCALE || style === MapStyle.WHITE) return '#d9d9d9';
    return '#dad5cd';
}

/** Whether a style is one of the hosted `MapStyle`s. */
export function isHostedStyle(style: StyleInput | undefined): style is MapStyleValue {
    return typeof style === 'string' && (Object.values(MapStyle) as string[]).includes(style);
}

/**
 * What a hosted style turns on unless the map's options say otherwise: Outdoor bundles hillshade + contour lines;
 * 3D buildings are on for the Streets colour family (every flat theme is a Streets variant) and off for Outdoor and
 * the imagery styles (the photography already shows the real roofs) — the incumbents' split; `buildings: true` opts
 * in.
 */
export function styleDefaults(
    style: StyleInput,
    asked: { terrain?: boolean; contours?: boolean; buildings?: boolean | BuildingsOptions },
): { terrain: boolean; contours: boolean; buildings: BuildingsOptions | false } {
    const isOutdoor = style === MapStyle.OUTDOOR;
    const isSatellite = style === MapStyle.SATELLITE || style === MapStyle.HYBRID;
    const b = asked.buildings;
    return {
        terrain: asked.terrain ?? isOutdoor,
        contours: asked.contours ?? isOutdoor,
        buildings:
            b === false || (b === undefined && (isOutdoor || isSatellite))
                ? false
                : { color: defaultBuildingsColor(style), ...(b === true || b === undefined ? {} : b) },
    };
}

/** The hosted styles with a dark map, where the map's own chrome (the credit) is drawn dark too. */
export function isDarkStyle(style: StyleInput | undefined): boolean {
    return style === MapStyle.DARK || style === MapStyle.BLACK;
}
