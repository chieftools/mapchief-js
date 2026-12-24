/**
 * 3D buildings — real roof shapes (LoD2), rendered from per-country
 * OGC 3D Tiles tilesets.
 *
 * The tilesets are served CDN-direct like the basemap: the tile-token
 * response carries a `buildings` block (CDN base URL + one directory-scoped
 * signed query valid for every tileset artifact). Rendering is a MapLibre
 * custom layer driving three.js + `3d-tiles-renderer`, so it works on top of
 * any flat style; it clashes with MapLibre's 3D terrain mesh, which is why
 * the `Map` wiring suspends it while terrain is enabled.
 *
 * How the geometry lands on the map (the official MapLibre "3D tiles"
 * example approach, extended with dynamic re-anchoring):
 *   - Tiles are in ECEF (EPSG:4978). Per anchor point we build a rotation +
 *     translation that puts the scene in a local east/up/-north metre frame
 *     at the anchor, and a `localTransform` that maps that frame into the
 *     mercator square. The render camera's projection matrix is MapLibre's
 *     main matrix times `localTransform`, so alignment with the basemap is
 *     exact by construction.
 *   - Web-mercator scale varies with latitude, so one fixed anchor would
 *     misplace buildings far from it. The anchor follows the map centre
 *     (re-anchored after ~3 km of travel) — the approximation is only ever
 *     evaluated near the viewport, where its error is sub-pixel.
 *   - The LOD camera (screen-space-error + culling input for
 *     `3d-tiles-renderer`) is recovered by factoring MapLibre's view out of
 *     the combined matrix, so tile selection uses real metre distances.
 *   - Building altitudes are ellipsoidal. To make the local ground sit on
 *     the flat map plane, the anchor's ellipsoidal height is estimated as
 *     DEM ground elevation (sampled from the terrain tile endpoint) plus a
 *     per-country geoid offset.
 */
import type { Map as MaplibreMap, CustomLayerInterface, CustomRenderMethodInput } from 'maplibre-gl';
import { MercatorCoordinate } from 'maplibre-gl';
import {
    AmbientLight,
    DirectionalLight,
    Matrix4,
    Mesh,
    MeshLambertMaterial,
    PerspectiveCamera,
    Scene,
    Vector2,
    WebGLRenderer,
} from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/plugins';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

import { BUILDINGS_MIN_ZOOM, buildingsCoverage, intersectsBuildingsCoverage } from './buildings-coverage.js';

/** The `buildings` block of the tile-token response. */
export type BuildingsAccess = {
    baseUrl: string;
    /** Signed query string valid for every tileset artifact. */
    query: string;
    expiresAt?: number;
    countries: string[];
    /** `{CC: [west, south, east, north]}` per covered country. */
    coverage?: Record<string, [number, number, number, number]>;
    /**
     * Countries whose buildings are (also) one compact archive. Read by the 3D map (`@chieftools/mapchief/gl`), which
     * takes a country's archive when there is one and its tileset otherwise. The standard `Map` draws tilesets
     * only: `countries` and `coverage` never list a country that has just an archive, so it shows the basemap's
     * building blocks there.
     */
    archives?: BuildingArchive[];
};

/** One entry of `buildings.archives` in the tile-token response. */
export type BuildingArchive = {
    id: string;
    country: string;
    /** The archive's URL under `baseUrl`; every range request carries `query`. */
    url: string;
    bounds: [number, number, number, number];
    attribution?: string | null;
};

export type BuildingsOptions = {
    /** ISO country codes to show. Default: every covered country. */
    countries?: string[];
    /** Building colour (any CSS colour). Default: theme-appropriate grey —
     *  the `Map` wiring picks light/dark based on the style. */
    color?: string;
    /** Minimum zoom at which buildings appear. Default 14. */
    minZoom?: number;
    /** Level-of-detail target (screen-space error, px). Lower = more detail
     *  and more downloads. Default 16. */
    errorTarget?: number;
    /** Direct tileset URLs per country, bypassing the CDN access block.
     *  For development/testing only. */
    tilesetUrls?: Record<string, string>;
};

export type BuildingsHandle = {
    /** Remove the layer, dispose every tileset + GL resource. Idempotent. */
    destroy: () => void;
};

type AttachOptions = {
    /** Latest signed access block — re-read on every tile request so
     *  background token refreshes flow through. */
    access: () => BuildingsAccess | null;
    /** Resolves once the session has a token that can be used (which carries the block). */
    ensureAccess: () => Promise<void>;
    /** `{z}/{x}/{y}` URL template for terrain DEM tiles (Terrarium WebP),
     *  used to sample the local ground elevation. Optional — without it the
     *  ground estimate falls back to the geoid offset alone. */
    terrainTileUrl?: string | null;
    /** Unique per-map suffix for layer/source ids. */
    instanceId: string;
    options: BuildingsOptions;
    fetchImpl: typeof fetch;
};

/** Ellipsoidal height of the local vertical datum's zero (≈ geoid
 *  undulation), metres, per country. Added to the DEM ground sample to get
 *  the anchor's ellipsoidal height. A couple of metres of error is fine —
 *  at street zoom it is sub-pixel. A newly covered country without an entry
 *  anchors at 0 m (roofs tens of metres off) until its offset is added here
 *  too. */
const GEOID_OFFSET: Record<string, number> = {
    NL: 43.5,
};

/** Re-anchor after the map centre travels this far from the anchor. */
const RE_ANCHOR_METERS = 3_000;

const DEFAULT_ERROR_TARGET = 16;
const DEFAULT_COLOR = '#dad5cd';

// WGS84
const WGS84_A = 6378137.0;
const WGS84_E2 = 6.69437999014e-3;

/** Geodetic → ECEF (metres). */
function ecefFromLngLat(lng: number, lat: number, alt: number): [number, number, number] {
    const lam = (lng * Math.PI) / 180;
    const phi = (lat * Math.PI) / 180;
    const sinPhi = Math.sin(phi);
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
    return [
        (n + alt) * Math.cos(phi) * Math.cos(lam),
        (n + alt) * Math.cos(phi) * Math.sin(lam),
        (n * (1 - WGS84_E2) + alt) * sinPhi,
    ];
}

/** Rough ground distance in metres between two lng/lat points. */
function roughDistanceMeters(a: [number, number], b: [number, number]): number {
    const dLat = (b[1] - a[1]) * 111_320;
    const dLng = (b[0] - a[0]) * 111_320 * Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
    return Math.hypot(dLat, dLng);
}

/**
 * ECEF → local frame at the anchor: x = east, y = up, z = -north (a y-up
 * frame, matching the three.js convention used by the MapLibre example; the
 * `localTransform` below rotates it into the z-up mercator square).
 * Returns `R * translate(-anchorEcef)`.
 */
function ecefToLocalMatrix(lng: number, lat: number, alt: number): Matrix4 {
    const lam = (lng * Math.PI) / 180;
    const phi = (lat * Math.PI) / 180;
    const sinLam = Math.sin(lam);
    const cosLam = Math.cos(lam);
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    // ENU basis vectors in ECEF.
    const east = [-sinLam, cosLam, 0];
    const north = [-cosLam * sinPhi, -sinLam * sinPhi, cosPhi];
    const up = [cosPhi * cosLam, cosPhi * sinLam, sinPhi];
    // Rows: east, up, -north.
    const rot = new Matrix4().set(
        east[0], east[1], east[2], 0,
        up[0], up[1], up[2], 0,
        -north[0], -north[1], -north[2], 0,
        0, 0, 0, 1,
    );
    const [ax, ay, az] = ecefFromLngLat(lng, lat, alt);
    return rot.multiply(new Matrix4().makeTranslation(-ax, -ay, -az));
}

/** Local y-up metre frame at the anchor → mercator square. `altitude` lifts
 *  the frame's origin (used to sit buildings on MapLibre's 3D-terrain mesh —
 *  the "3D model on terrain" pattern from the official examples). */
function localToMercatorMatrix(lng: number, lat: number, altitude: number): Matrix4 {
    const anchor = MercatorCoordinate.fromLngLat([lng, lat], altitude);
    const s = anchor.meterInMercatorCoordinateUnits();
    return new Matrix4()
        .makeTranslation(anchor.x, anchor.y, anchor.z ?? 0)
        .scale({ x: s, y: -s, z: s } as never)
        .multiply(new Matrix4().makeRotationX(Math.PI / 2));
}

/**
 * Sample the ground elevation (metres above sea level) at a point from a
 * Terrarium-encoded DEM tile. Returns `null` on any failure — callers fall
 * back to the geoid-only estimate.
 */
async function sampleGroundElevation(
    lng: number,
    lat: number,
    urlTemplate: string,
    fetchImpl: typeof fetch,
): Promise<number | null> {
    try {
        const z = 12;
        const scale = 2 ** z;
        const latRad = (lat * Math.PI) / 180;
        const fx = ((lng + 180) / 360) * scale;
        const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * scale;
        const x = Math.floor(fx);
        const y = Math.floor(fy);
        const url = urlTemplate
            .replace('{z}', String(z))
            .replace('{x}', String(x))
            .replace('{y}', String(y));
        const res = await fetchImpl(url);
        if (!res.ok) return null;
        const bitmap = await createImageBitmap(await res.blob());
        const canvas = new OffscreenCanvas(1, 1);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        const px = Math.min(bitmap.width - 1, Math.floor((fx - x) * bitmap.width));
        const py = Math.min(bitmap.height - 1, Math.floor((fy - y) * bitmap.height));
        ctx.drawImage(bitmap, px, py, 1, 1, 0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        bitmap.close();
        return r * 256 + g + b / 256 - 32768;
    } catch {
        return null;
    }
}

export function attachBuildings(map: MaplibreMap, attach: AttachOptions): BuildingsHandle {
    const { instanceId, fetchImpl } = attach;
    const minZoom = attach.options.minZoom ?? BUILDINGS_MIN_ZOOM;
    const errorTarget = attach.options.errorTarget ?? DEFAULT_ERROR_TARGET;
    const layerId = `rijwind-buildings-${instanceId}`;
    const attributionSourceId = `rijwind-buildings-attribution-${instanceId}`;

    let destroyed = false;
    let renderer: WebGLRenderer | null = null;
    let scene: Scene | null = null;
    let renderCamera: PerspectiveCamera | null = null;
    let tilesCamera: PerspectiveCamera | null = null;
    let localTransform: Matrix4 | null = null;
    const tilesRenderers: TilesRenderer[] = [];
    const material = new MeshLambertMaterial({
        color: attach.options.color ?? DEFAULT_COLOR,
        flatShading: true,
    });

    // ── anchoring ─────────────────────────────────────────────────────────
    let anchor: { lng: number; lat: number } | null = null;
    /** Ground elevation (m ASL) at the anchor; refined async from the DEM. */
    let groundElevation = 0;
    /** Height of MapLibre's 3D-terrain mesh at the anchor (exaggeration
     *  included), so buildings ride on top of it instead of clipping into
     *  it. 0 while terrain is off. Re-checked every frame (cheap lookup). */
    let terrainMeshOffset = 0;
    let elevationSample = 0; // bumps to invalidate stale async samples

    const geoidOffset = (): number => {
        const a = anchor;
        if (a) {
            for (const [cc, [w, s, e, n]] of Object.entries(buildingsCoverage())) {
                if (a.lng >= w && a.lng <= e && a.lat >= s && a.lat <= n) {
                    return GEOID_OFFSET[cc] ?? 0;
                }
            }
        }
        const first = Object.keys(buildingsCoverage())[0];
        return first ? (GEOID_OFFSET[first] ?? 0) : 0;
    };

    /** Recompute the group + local matrices for the current anchor. */
    const applyAnchor = (): void => {
        if (!anchor) return;
        const alt = groundElevation + geoidOffset();
        const groupMatrix = ecefToLocalMatrix(anchor.lng, anchor.lat, alt);
        for (const tiles of tilesRenderers) {
            tiles.group.matrix.copy(groupMatrix);
            tiles.group.matrixAutoUpdate = false;
            tiles.group.updateMatrixWorld(true);
        }
        localTransform = localToMercatorMatrix(anchor.lng, anchor.lat, terrainMeshOffset);
    };

    const reAnchor = (lng: number, lat: number): void => {
        anchor = { lng, lat };
        applyAnchor();
        if (!attach.terrainTileUrl) return;
        const sample = ++elevationSample;
        void sampleGroundElevation(lng, lat, attach.terrainTileUrl, fetchImpl).then((elev) => {
            if (destroyed || elev === null || sample !== elevationSample) return;
            if (Math.abs(elev - groundElevation) < 0.5) return;
            groundElevation = elev;
            applyAnchor();
            map.triggerRepaint();
        });
    };

    // ── tileset access ────────────────────────────────────────────────────
    const countries = (): string[] => {
        const covered = attach.options.tilesetUrls
            ? Object.keys(attach.options.tilesetUrls)
            : (attach.access()?.countries ?? []).filter((cc) => cc in buildingsCoverage());
        const wanted = attach.options.countries?.map((c) => c.toUpperCase());
        return wanted ? covered.filter((c) => wanted.includes(c)) : covered;
    };

    const tilesetUrl = (cc: string): string | null => {
        const direct = attach.options.tilesetUrls?.[cc];
        if (direct) return direct;
        const access = attach.access();
        if (!access) return null;
        return `${access.baseUrl.replace(/\/$/, '')}/${cc}/tileset.json`;
    };

    /** Appends the (current) signed query to every tileset request, so
     *  background token refreshes flow through mid-session. Signed at the
     *  fetch, which waits for a new token when the last one expired. */
    const signedQueryPlugin = {
        name: 'rijwind-signed-query',
        fetchData: async (url: string, options?: RequestInit): Promise<Response> => {
            await attach.ensureAccess();
            const query = attach.access()?.query;
            const signed = !query || url.includes('token_path=') ? url : url + (url.includes('?') ? '&' : '?') + query;
            return fetch(signed, options);
        },
    };

    function createTilesRenderer(cc: string): TilesRenderer | null {
        const url = tilesetUrl(cc);
        if (!url) return null;
        const tiles = new TilesRenderer(url);
        tiles.errorTarget = errorTarget;
        tiles.registerPlugin(
            new GLTFExtensionsPlugin({
                metadata: false,
                meshoptDecoder: MeshoptDecoder,
            }),
        );
        if (!attach.options.tilesetUrls) {
            tiles.registerPlugin(signedQueryPlugin);
        }
        tiles.addEventListener('load-model', (ev) => {
            (ev as unknown as { scene: Scene }).scene.traverse((obj) => {
                if ((obj as Mesh).isMesh) (obj as Mesh).material = material;
            });
            map.triggerRepaint();
        });
        tiles.addEventListener('load-tileset', () => map.triggerRepaint());
        return tiles;
    }

    // ── custom layer ──────────────────────────────────────────────────────
    const customLayer: CustomLayerInterface = {
        id: layerId,
        type: 'custom',
        renderingMode: '3d',
        onAdd(_mapArg, gl) {
            renderCamera = new PerspectiveCamera();
            renderCamera.matrixAutoUpdate = false;
            tilesCamera = new PerspectiveCamera();
            tilesCamera.matrixAutoUpdate = false;
            scene = new Scene();
            scene.add(new AmbientLight(0xffffff, 2.2));
            const sun = new DirectionalLight(0xffffff, 1.4);
            sun.position.set(0.4, 1, 0.35); // scene is y-up: from high NE-ish
            scene.add(sun);

            renderer = new WebGLRenderer({
                canvas: map.getCanvas(),
                context: gl as WebGL2RenderingContext,
                antialias: true,
            });
            renderer.autoClear = false;

            for (const cc of countries()) {
                const tiles = createTilesRenderer(cc);
                if (!tiles || !scene || !tilesCamera || !renderer) continue;
                tiles.setCamera(tilesCamera);
                tiles.setResolutionFromRenderer(tilesCamera, renderer);
                scene.add(tiles.group);
                tilesRenderers.push(tiles);
            }

            const center = map.getCenter();
            reAnchor(center.lng, center.lat);
        },
        render(_gl, args: CustomRenderMethodInput) {
            if (destroyed || !renderer || !scene || !renderCamera || !tilesCamera) return;
            // A flat map draws and loads none: from straight above roof shapes hardly show.
            if (map.getPitch() === 0 || map.getZoom() < minZoom - 0.5) return;
            const b = map.getBounds();
            const view: [number, number, number, number] = [
                b.getWest(),
                b.getSouth(),
                b.getEast(),
                b.getNorth(),
            ];
            if (!intersectsBuildingsCoverage(view, countries())) return;

            // Follow the map centre so the (locally exact) mercator
            // linearisation is always evaluated near the viewport.
            const center = map.getCenter();
            if (!anchor || roughDistanceMeters([anchor.lng, anchor.lat], [center.lng, center.lat]) > RE_ANCHOR_METERS) {
                reAnchor(center.lng, center.lat);
            }

            // With MapLibre 3D terrain up, lift the scene onto the mesh at
            // the anchor (elevation incl. exaggeration) — otherwise buildings
            // clip into the raised ground. Cheap per-frame lookup; rebuild
            // only on real change.
            const meshElev =
                map.getTerrain() && anchor
                    ? (map.queryTerrainElevation([anchor.lng, anchor.lat]) ?? terrainMeshOffset)
                    : 0;
            if (Math.abs(meshElev - terrainMeshOffset) > 0.5 && anchor) {
                terrainMeshOffset = meshElev;
                localTransform = localToMercatorMatrix(anchor.lng, anchor.lat, terrainMeshOffset);
            }
            if (!localTransform) return;

            // Canvas can resize after construction — keep the renderer and
            // the SSE resolution in sync.
            const canvas = map.getCanvas();
            const size = renderer.getSize(new Vector2());
            if (size.x !== canvas.width || size.y !== canvas.height) {
                renderer.setSize(canvas.width, canvas.height, false);
                for (const tiles of tilesRenderers) {
                    tiles.setResolution(tilesCamera, canvas.width, canvas.height);
                }
            }

            // Render camera: MapLibre's mercator matrix × our local frame —
            // alignment with the basemap is exact by construction.
            const combined = new Matrix4()
                .fromArray(args.defaultProjectionData.mainMatrix as unknown as number[])
                .multiply(localTransform);
            renderCamera.projectionMatrix.copy(combined);
            renderCamera.projectionMatrixInverse.copy(combined).invert();

            // LOD camera: factor MapLibre's projection back out, leaving a
            // metric view matrix — tile selection sees real distances.
            const projection = new Matrix4().fromArray(args.projectionMatrix as unknown as number[]);
            const view4 = projection.clone().invert().multiply(combined);
            tilesCamera.projectionMatrix.copy(projection);
            tilesCamera.projectionMatrixInverse.copy(projection).invert();
            tilesCamera.matrixWorldInverse.copy(view4);
            tilesCamera.matrix.copy(view4).invert();
            tilesCamera.matrixWorld.copy(tilesCamera.matrix);

            let loading = false;
            for (const tiles of tilesRenderers) {
                tiles.update();
                if (tiles.loadProgress < 1) loading = true;
            }

            renderer.resetState();
            renderer.render(scene, renderCamera);
            if (loading) map.triggerRepaint();
        },
        onRemove() {
            for (const tiles of tilesRenderers) tiles.dispose();
            tilesRenderers.length = 0;
            renderer?.dispose();
            renderer = null;
            scene = null;
        },
    };

    // Attribution rides an (empty, invisible) source — MapLibre only shows
    // attribution for sources in use. The credits page names each country's
    // data source, so the map itself stays clutter-free.
    function addAttribution(): void {
        if (map.getSource(attributionSourceId)) return;
        map.addSource(attributionSourceId, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
            attribution: '<a href="https://rijwind.com/credits" target="_blank">© building data</a>',
        });
        map.addLayer({
            id: `${attributionSourceId}-layer`,
            type: 'circle',
            source: attributionSourceId,
        });
    }

    // Bootstrap: the access block arrives with the session's first token
    // (already in flight for the basemap), so this resolves quickly.
    void (async () => {
        try {
            if (!attach.options.tilesetUrls) await attach.ensureAccess();
            if (destroyed) return;
            // Under the labels.
            const beforeId = firstSymbolLayerId(map);
            map.addLayer(customLayer, beforeId);
            addAttribution();
        } catch (err) {
            console.error('mapchief: failed to enable 3D buildings', err);
        }
    })();

    return {
        destroy: () => {
            if (destroyed) return;
            destroyed = true;
            if (map.getLayer(layerId)) map.removeLayer(layerId);
            if (map.getLayer(`${attributionSourceId}-layer`)) {
                map.removeLayer(`${attributionSourceId}-layer`);
            }
            if (map.getSource(attributionSourceId)) map.removeSource(attributionSourceId);
            material.dispose();
        },
    };
}

/** Buildings render under the basemap's labels. */
function firstSymbolLayerId(map: MaplibreMap): string | undefined {
    try {
        return map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
    } catch {
        return undefined;
    }
}
