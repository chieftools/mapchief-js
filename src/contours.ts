/**
 * Outdoor contour lines, generated in the browser with `maplibre-contour`.
 *
 * The Outdoor style draws elevation contour lines. Rather than hosting a
 * pre-baked contour tileset (100s of GB per variation), `maplibre-contour`
 * derives the isolines on the fly from the same raster-dem elevation data the
 * basemap already uses for hillshade — infinite control, nothing extra to
 * store. It fetches DEM tiles itself from a plain `{z}/{x}/{y}` URL (it can't
 * read a PMTiles archive, and inside its web worker it can't attach a Bearer
 * header), so we point it at the Map Chief terrain tile endpoint with the API key
 * in the query string. Those tiles are free within the map session.
 *
 * `injectContours` is the contour counterpart of `injectTerrain`: it spins up a
 * per-map `DemSource`, registers its MapLibre protocols, and adds a vector
 * contour source plus line + label layers to a resolved style. It returns a
 * handle whose `destroy()` unregisters the protocols — call it from
 * `Map.remove`.
 */
import maplibregl, { type LayerSpecification, type StyleSpecification } from 'maplibre-gl';
import mlcontour from 'maplibre-contour';

/** Source id for the generated contour vector tiles. */
const CONTOUR_SOURCE = 'mapchief-contours';
/** Stable layer ids, so callers can restyle or remove them. */
export const CONTOUR_LINE_LAYER = 'mapchief-contour-line';
export const CONTOUR_LABEL_LAYER = 'mapchief-contour-label';

export type ContourHandle = {
    /** Unregister this map's contour protocols. Idempotent. */
    destroy: () => void;
};

export type InjectContoursOptions = {
    /** `{z}/{x}/{y}` terrain DEM tile url (API key already in the query). */
    terrainTileUrl: string;
    /** Unique MapLibre protocol-id prefix for this map's `DemSource`, so
     *  several maps on one page don't collide. */
    id: string;
    /** Max zoom present in the DEM archive (Map Chief terrain = 12). */
    demMaxZoom?: number;
};

export function injectContours(
    style: StyleSpecification,
    options: InjectContoursOptions,
): ContourHandle {
    const demSource = new mlcontour.DemSource({
        url: options.terrainTileUrl,
        encoding: 'terrarium',
        maxzoom: options.demMaxZoom ?? 12,
        // Generate isolines off the UI thread so panning stays smooth.
        worker: true,
        id: options.id,
    });
    demSource.setupMaplibre(maplibregl);

    // Thresholds tuned for the ~30 m terrain DEM: `[minor, major]` spacing in
    // metres per zoom, finer as you zoom in. The major line (level === 1) is
    // drawn heavier and is the only one labelled.
    style.sources[CONTOUR_SOURCE] = {
        type: 'vector',
        tiles: [
            demSource.contourProtocolUrl({
                // [minor, major] metres per zoom. Coarse on purpose (50 m minor
                // / 250 m major even at high zoom) so flat regions near sea
                // level aren't cluttered with near-useless low-interval lines.
                // z11–12 are coarser still: a tile there covers the most ground
                // per pixel, and in steep terrain dense intervals produce single
                // isolines long enough to trip MapLibre's 65 535-vertices-per-
                // segment warning.
                // (which also carries a DataCloneError workaround its
                // `worker: false` mode needs and our `worker: true` doesn't —
                // the worker hop copies each contour buffer).
                thresholds: { 11: [200, 1000], 12: [100, 500], 13: [50, 250] },
                elevationKey: 'ele',
                levelKey: 'level',
                contourLayer: 'contours',
                buffer: 1,
            }),
        ],
        maxzoom: 15,
    };

    const lineLayer: LayerSpecification = {
        id: CONTOUR_LINE_LAYER,
        type: 'line',
        source: CONTOUR_SOURCE,
        'source-layer': 'contours',
        // Only useful once zoomed into terrain — hide at country/continent zoom.
        minzoom: 11,
        paint: {
            // Muted topographic brown; major lines a touch heavier.
            'line-color': 'rgba(150, 116, 74, 0.5)',
            'line-width': ['match', ['get', 'level'], 1, 1.1, 0.5],
        },
    };
    const labelLayer: LayerSpecification = {
        id: CONTOUR_LABEL_LAYER,
        type: 'symbol',
        source: CONTOUR_SOURCE,
        'source-layer': 'contours',
        minzoom: 12,
        // Only the major contours carry an elevation label — minor labels
        // clutter the map.
        filter: ['>', ['get', 'level'], 0],
        layout: {
            'symbol-placement': 'line',
            'text-size': 11,
            'text-field': ['concat', ['number-format', ['get', 'ele'], {}], ' m'],
            // The Map Chief basemap glyphs ship Noto Sans (see the style's
            // `glyphs` url), so this font stack is guaranteed present.
            'text-font': ['Noto Sans Regular'],
        },
        paint: {
            'text-color': '#6f5535',
            'text-halo-color': 'rgba(255, 255, 255, 0.85)',
            'text-halo-width': 1.2,
        },
    };

    // Contours sit above the hillshade + fills but below roads and labels (the
    // topographic convention — roads stay legible on top). Insert right after
    // the hillshade layer if present, else above the first line/symbol overlay.
    const at = contourInsertIndex(style.layers);
    style.layers.splice(at, 0, lineLayer, labelLayer);

    return {
        destroy: () => {
            // maplibre throws if you remove an unregistered protocol, so guard.
            try {
                maplibregl.removeProtocol(demSource.sharedDemProtocolId);
            } catch {
                /* already removed */
            }
            try {
                maplibregl.removeProtocol(demSource.contourProtocolId);
            } catch {
                /* already removed */
            }
        },
    };
}

/** Index to insert the contour layers at: just above the hillshade layer if
 *  the style has one, else above the first line/symbol overlay. */
function contourInsertIndex(layers: LayerSpecification[]): number {
    const hillshade = layers.findIndex((l) => l.type === 'hillshade');
    if (hillshade >= 0) return hillshade + 1;
    const firstOverlay = layers.findIndex((l) => l.type === 'line' || l.type === 'symbol');
    return firstOverlay >= 0 ? firstOverlay : layers.length;
}
