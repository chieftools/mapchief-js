/**
 * 3D buildings on the standard map: real roof shapes from the compact building archives, the same files the 3D map
 * reads. An archive is one PMTiles file per country on the CDN; the tile-token response lists them, with one signed
 * query that is valid for all of them.
 *
 * A MapLibre custom layer draws the tiles with a small WebGL program of its own. Every building stands on its own
 * foot: on a flat map all feet are at height 0, on 3D terrain they are where the terrain is.
 *
 * A flat map draws and loads none: from straight above roof shapes hardly show.
 */
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import { MercatorCoordinate } from 'maplibre-gl';
import { FetchSource, PMTiles } from 'pmtiles';

import { decodeBuildingTile, type BuildingTile } from './building-tile.js';

/** The `buildings` block of the tile-token response. */
export type BuildingsAccess = {
    baseUrl: string;
    /** Signed query string, valid for every archive. */
    query: string;
    expiresAt?: number;
    /** The countries that (also) have the older 3D Tiles, which SDKs up to 0.7.3 draw. Not read any more. */
    countries: string[];
    /** `{CC: [west, south, east, north]}` for `countries`. */
    coverage?: Record<string, [number, number, number, number]>;
    /** The building archives, one or more per country. */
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
    /** Building colour (any CSS colour). Default: a grey that suits the style. */
    color?: string;
    /** Minimum zoom at which buildings appear. Default 14. */
    minZoom?: number;
    /** @deprecated Has no effect: the buildings have one level of detail. */
    errorTarget?: number;
};

export type BuildingsHandle = {
    /** Remove the layer and free its memory. Idempotent. */
    destroy: () => void;
};

type AttachOptions = {
    /** Latest signed access block — re-read on every request so background token refreshes flow through. */
    access: () => BuildingsAccess | null;
    /** Resolves once the session has a token that can be used (which carries the block). */
    ensureAccess: () => Promise<void>;
    /** Unique per-map suffix for layer/source ids. */
    instanceId: string;
    /** Read on every frame, so a new colour shows at once. */
    options: () => BuildingsOptions;
};

const DEFAULT_MIN_ZOOM = 14;
const DEFAULT_COLOR = '#dad5cd';
/** Tiles fetched at the same time. */
const MAX_REQUESTS = 6;
/** How long to wait before asking again for something that failed. */
const RETRY_MS = 10_000;
/** Tiles out of view stay in memory up to this many bytes in all. */
const MEMORY_BUDGET = 192 * 1024 * 1024;
/** Corners per tile that its height on the terrain is taken from. */
const TERRAIN_SAMPLES = 9;

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec4 a_corner; // x, y (grid units), height above the foot, foot above the tile's ground (m)
uniform mat4 u_matrix;       // from metres east, metres south, metres up, all from the tile's corner
uniform float u_metres;      // per grid unit
uniform vec2 u_foot;         // how much of the foot's height counts, and what is added to it
uniform float u_sink;        // metres a foot reaches below the terrain
out highp vec3 v_position;
void main() {
    float foot = a_corner.w * u_foot.x + u_foot.y;
    float height = a_corner.z < 0.3 ? a_corner.z - u_sink : a_corner.z;
    v_position = vec3(a_corner.xy * u_metres, foot + height);
    gl_Position = u_matrix * vec4(v_position, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in highp vec3 v_position;
uniform vec3 u_color;        // linear light
out vec4 color;
const vec3 SUN = normalize(vec3(0.4, 0.35, 1.0)); // from the south-east (x runs east, y south)
void main() {
    // The face's own direction. (y runs south, which mirrors the cross product.)
    vec3 normal = -normalize(cross(dFdx(v_position), dFdy(v_position)));
    float light = 0.7 + 0.45 * max(dot(normal, SUN), 0.0);
    color = vec4(pow(min(u_color * light, 1.0), vec3(1.0 / 2.2)), 1.0);
}`;

type Archive = {
    info: BuildingArchive;
    file: PMTiles;
    /** The zoom its tiles are at, once the header is read. */
    zoom: number | null;
    opening: boolean;
    /** The last request failed. */
    failing: boolean;
    retryAt: number;
};

type Tile = {
    state: 'loading' | 'decoded' | 'drawable' | 'empty' | 'failed';
    abort?: AbortController;
    retryAt: number;
    data?: BuildingTile;
    mesh?: Mesh;
    lastUsed: number;
};

type Mesh = {
    vao: WebGLVertexArrayObject;
    buffers: WebGLBuffer[];
    count: number;
    bytes: number;
    z: number;
    x: number;
    y: number;
    grid: number;
    ground: number;
    /** A few of its corners: where, and how high the foot there is (metres above sea level, more or less). */
    samples: { lngLat: [number, number]; foot: number }[];
    /** Added to the feet so that they stand on the terrain: countries measure height from different zero levels. */
    shift: number;
};

export function attachBuildings(map: MaplibreMap, attach: AttachOptions): BuildingsHandle {
    const layerId = `mapchief-buildings-${attach.instanceId}`;
    const creditPrefix = `mapchief-buildings-attribution-${attach.instanceId}`;

    let destroyed = false;
    let gl: WebGL2RenderingContext | null = null;
    let program: WebGLProgram | null = null;
    let uniforms: Record<'matrix' | 'metres' | 'foot' | 'sink' | 'color', WebGLUniformLocation | null> | null = null;
    let frame = 0;
    let requests = 0;
    let askingAccess = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const archives = new globalThis.Map<string, Archive>();
    const tiles = new globalThis.Map<string, Tile>();

    /** Look again after a while: something failed. */
    function retryLater(): number {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => map.triggerRepaint(), RETRY_MS + 50);
        return Date.now() + RETRY_MS;
    }

    // ── archives ──────────────────────────────────────────────────────────

    function openFile(info: BuildingArchive): PMTiles {
        const inner = new FetchSource(info.url);
        return new PMTiles({
            getKey: () => info.url,
            getBytes: async (offset, length, signal, etag) => {
                // Signed at the request, which waits for a new token when the last one expired.
                await attach.ensureAccess();
                inner.url = `${info.url}?${attach.access()?.query ?? ''}`;
                return inner.getBytes(offset, length, signal, etag);
            },
        });
    }

    /** A request failed: try again in a while, with the file opened anew (pmtiles remembers a failed read of its
     *  directories). Said once in the console, not for every tile of every attempt. */
    function failed(archive: Archive, err: unknown): number {
        archive.file = openFile(archive.info);
        if (!archive.failing) console.error(`mapchief: failed to load the 3D buildings of ${archive.info.country}`, err);
        archive.failing = true;
        return retryLater();
    }

    /** The archives with buildings in view, as far as they are open; opens the others. */
    function archivesInView(): Archive[] {
        const access = attach.access();
        if (!access) {
            if (!askingAccess) {
                askingAccess = true;
                attach
                    .ensureAccess()
                    .then(() => map.triggerRepaint(), retryLater)
                    .finally(() => (askingAccess = false));
            }
            return [];
        }
        const wanted = attach.options().countries?.map((c) => c.toUpperCase());
        const view = map.getBounds();
        const found: Archive[] = [];
        for (const info of access.archives ?? []) {
            if (wanted && !wanted.includes(info.country)) continue;
            const [west, south, east, north] = info.bounds;
            if (view.getWest() > east || view.getEast() < west || view.getSouth() > north || view.getNorth() < south) continue;
            let archive = archives.get(info.url);
            if (!archive) {
                archive = { info, file: openFile(info), zoom: null, opening: false, failing: false, retryAt: 0 };
                archives.set(info.url, archive);
            }
            if (archive.zoom !== null) found.push(archive);
            else if (!archive.opening && Date.now() >= archive.retryAt) void readHeader(archive);
        }
        return found;
    }

    async function readHeader(archive: Archive): Promise<void> {
        archive.opening = true;
        try {
            // (The zoom below it holds the buildings' ids, which the map has no use for.)
            archive.zoom = (await archive.file.getHeader()).minZoom;
            map.triggerRepaint();
        } catch (err) {
            if (!destroyed) archive.retryAt = failed(archive, err);
        } finally {
            archive.opening = false;
        }
    }

    // ── tiles ─────────────────────────────────────────────────────────────

    /** The tiles to show, nearest to the centre first. */
    function tilesInView(minZoom: number): { key: string; archive: Archive; z: number; x: number; y: number }[] {
        return archivesInView().flatMap((archive) => {
            const z = archive.zoom!;
            const [west, south, east, north] = archive.info.bounds;
            const n = 2 ** z;
            const min = MercatorCoordinate.fromLngLat([west, north]);
            const max = MercatorCoordinate.fromLngLat([east, south]);
            // MapLibre wants less detailed tiles further away. The archive has none, so this is also how far the
            // buildings reach: some kilometres, the same at every zoom.
            const cover = {
                minzoom: z,
                maxzoom: z,
                tileSize: 256 / 2 ** (z - Math.min(DEFAULT_MIN_ZOOM, minZoom)),
                // (Not in MapLibre's types, but without it tiles near the camera are missed on high ground.)
                terrain: map.terrain,
            };
            return map
                .coveringTiles(cover)
                .map((id) => id.canonical)
                .filter((t) => t.x + 1 > min.x * n && t.x < max.x * n && t.y + 1 > min.y * n && t.y < max.y * n)
                .map((t) => ({ key: `${archive.info.url}#${z}/${t.x}/${t.y}`, archive, z, x: t.x, y: t.y }));
        });
    }

    async function load(key: string, archive: Archive, z: number, x: number, y: number): Promise<void> {
        const tile: Tile = { state: 'loading', abort: new AbortController(), retryAt: 0, lastUsed: frame };
        tiles.set(key, tile);
        requests++;
        try {
            const bytes = (await archive.file.getZxy(z, x, y, tile.abort!.signal))?.data;
            if (tiles.get(key) !== tile) return;
            archive.failing = false;
            tile.data = bytes ? decodeBuildingTile(new Uint8Array(bytes)) : undefined;
            tile.state = tile.data?.indices.length ? 'decoded' : 'empty';
        } catch (err) {
            if (tiles.get(key) !== tile) return;
            tile.state = 'failed';
            tile.retryAt = failed(archive, err);
        } finally {
            requests--;
            if (!destroyed) map.triggerRepaint();
        }
    }

    /** Stop loading, or free the memory of, tiles that are out of view. */
    function dropTiles(): void {
        let bytes = 0;
        for (const [key, tile] of tiles) {
            if (tile.state === 'loading' && tile.lastUsed !== frame) {
                tiles.delete(key);
                tile.abort!.abort();
            }
            bytes += tile.mesh?.bytes ?? 0;
        }
        if (bytes <= MEMORY_BUDGET) return;
        const unused = [...tiles].filter(([, t]) => t.mesh && t.lastUsed !== frame).sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
        for (const [key, tile] of unused) {
            if (bytes <= MEMORY_BUDGET) break;
            bytes -= tile.mesh!.bytes;
            free(tile);
            tiles.delete(key);
        }
    }

    function free(tile: Tile): void {
        if (!tile.mesh || !gl) return;
        gl.deleteVertexArray(tile.mesh.vao);
        for (const buffer of tile.mesh.buffers) gl.deleteBuffer(buffer);
        tile.mesh = undefined;
    }

    /** Only while drawing: elsewhere MapLibre doesn't expect its buffers to change. */
    function upload(gl: WebGL2RenderingContext, t: BuildingTile): Mesh {
        const vao = gl.createVertexArray();
        const buffers = [gl.createBuffer(), gl.createBuffer()];
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]);
        gl.bufferData(gl.ARRAY_BUFFER, t.vertices, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers[1]);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, t.indices, gl.STATIC_DRAW);

        const corners = t.vertices.length / 4;
        const samples = Array.from({ length: TERRAIN_SAMPLES }, (_, k) => {
            const v = Math.floor(((k + 0.5) / TERRAIN_SAMPLES) * corners) * 4;
            const at = new MercatorCoordinate(
                (t.x + t.vertices[v] / t.grid) / 2 ** t.z,
                (t.y + t.vertices[v + 1] / t.grid) / 2 ** t.z,
            ).toLngLat();
            return { lngLat: [at.lng, at.lat] as [number, number], foot: t.ground + t.vertices[v + 3] };
        });
        return {
            vao,
            buffers,
            count: t.indices.length,
            bytes: t.vertices.byteLength + t.indices.byteLength,
            z: t.z,
            x: t.x,
            y: t.y,
            grid: t.grid,
            ground: t.ground,
            samples,
            shift: terrainShift(samples) ?? 0,
        };
    }

    // ── terrain ───────────────────────────────────────────────────────────

    /** What to add to a tile's heights so that most of its buildings stand on the terrain; null without terrain. */
    function terrainShift(samples: Mesh['samples']): number | null {
        const exaggeration = map.getTerrain()?.exaggeration ?? 1;
        if (!map.getTerrain() || !exaggeration) return null;
        const gaps = samples.map((s) => (map.queryTerrainElevation(s.lngLat) ?? 0) / exaggeration - s.foot).sort((a, b) => a - b);
        return gaps[gaps.length >> 1];
    }

    /** Once the map is at rest its terrain is complete: put the buildings in view on it. */
    const settleOnTerrain = (): void => {
        if (!map.getTerrain()) return;
        let moved = false;
        for (const tile of tiles.values()) {
            if (!tile.mesh || tile.lastUsed !== frame) continue;
            const shift = terrainShift(tile.mesh.samples) ?? 0;
            if (Math.abs(shift - tile.mesh.shift) < 0.3) continue;
            tile.mesh.shift = shift;
            moved = true;
        }
        if (moved) map.triggerRepaint();
    };

    // ── drawing ───────────────────────────────────────────────────────────

    function draw(gl: WebGL2RenderingContext, meshes: Mesh[], matrix: ArrayLike<number>): void {
        const terrain = map.getTerrain();
        const exaggeration = terrain ? (terrain.exaggeration ?? 1) : 0;
        // The map's matrix takes heights in the scale of its centre.
        const perMetre = MercatorCoordinate.fromLngLat(map.getCenter(), 1).z;
        gl.useProgram(program);
        gl.disable(gl.CULL_FACE);
        gl.uniform3fv(uniforms!.color, linearColor(attach.options().color ?? DEFAULT_COLOR));
        gl.uniform1f(uniforms!.sink, terrain ? 5 : 0);
        for (const m of meshes) {
            const size = 1 / 2 ** m.z;
            const metres = size / new MercatorCoordinate(0, (m.y + 0.5) * size).meterInMercatorCoordinateUnits();
            // In doubles, from the tile's own corner: the numbers the GPU gets stay small enough to be exact.
            gl.uniformMatrix4fv(uniforms!.matrix, false, moveAndScale(matrix, m.x * size, m.y * size, size / metres, perMetre));
            gl.uniform1f(uniforms!.metres, metres / m.grid);
            gl.uniform2f(uniforms!.foot, exaggeration, exaggeration * (m.ground + m.shift));
            gl.bindVertexArray(m.vao);
            gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
        }
        gl.bindVertexArray(null);
    }

    const layer: CustomLayerInterface = {
        id: layerId,
        type: 'custom',
        renderingMode: '3d',
        onAdd(_map, context) {
            if (!(context instanceof WebGL2RenderingContext)) return;
            gl = context;
            program = link(gl);
            const at = (name: string) => gl!.getUniformLocation(program!, name);
            uniforms = { matrix: at('u_matrix'), metres: at('u_metres'), foot: at('u_foot'), sink: at('u_sink'), color: at('u_color') };
        },
        render(_gl, args: CustomRenderMethodInput) {
            if (destroyed || !gl) return;
            frame++;
            const minZoom = attach.options().minZoom ?? DEFAULT_MIN_ZOOM;
            const inView = map.getPitch() > 0 && map.getZoom() >= minZoom ? tilesInView(minZoom) : [];

            const meshes: Mesh[] = [];
            const drawn = new Set<Archive>();
            for (const { key } of inView) {
                const tile = tiles.get(key);
                if (tile) tile.lastUsed = frame;
            }
            dropTiles();
            for (const { key, archive, z, x, y } of inView) {
                const tile = tiles.get(key);
                if (!tile || (tile.state === 'failed' && Date.now() >= tile.retryAt)) {
                    if (requests < MAX_REQUESTS) void load(key, archive, z, x, y);
                    continue;
                }
                if (tile.state === 'decoded') {
                    tile.mesh = upload(gl, tile.data!);
                    tile.data = undefined;
                    tile.state = 'drawable';
                }
                if (!tile.mesh) continue;
                meshes.push(tile.mesh);
                drawn.add(archive);
            }
            if (meshes.length) draw(gl, meshes, args.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>);
            showCredits([...drawn]);
        },
        onRemove() {
            for (const tile of tiles.values()) {
                tile.abort?.abort();
                free(tile);
            }
            tiles.clear();
            if (program) gl?.deleteProgram(program);
            gl = null;
        },
    };

    // ── credits ───────────────────────────────────────────────────────────

    /** The credits on the map, by source id. */
    let credits: string[] = [];

    /** The data licences ask for a credit with the buildings on screen. MapLibre shows those of sources in use, so each
     *  archive drawn gets an empty source with its credit. Changed after the frame: not while MapLibre is drawing. */
    function showCredits(drawn: Archive[]): void {
        const wanted = drawn.map((a) => `${creditPrefix}-${a.info.id}`).sort();
        if (wanted.join() === credits.join()) return;
        const old = credits;
        credits = wanted;
        queueMicrotask(() => {
            if (destroyed || !map.getLayer(layerId)) return;
            for (const id of old) if (!wanted.includes(id)) removeCredit(id);
            for (const { info } of drawn) {
                const id = `${creditPrefix}-${info.id}`;
                if (map.getSource(id)) continue;
                map.addSource(id, {
                    type: 'geojson',
                    data: { type: 'FeatureCollection', features: [] },
                    attribution: credit(info.attribution),
                });
                map.addLayer({ id, type: 'circle', source: id });
            }
        });
    }

    function removeCredit(id: string): void {
        if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(id)) map.removeSource(id);
    }

    map.addLayer(layer, firstSymbolLayerId(map));
    map.on('idle', settleOnTerrain);

    return {
        destroy: () => {
            if (destroyed) return;
            destroyed = true;
            clearTimeout(retryTimer);
            map.off('idle', settleOnTerrain);
            if (map.getLayer(layerId)) map.removeLayer(layerId);
            for (const id of credits) removeCredit(id);
        },
    };
}

/** An archive's credit as HTML, as the 3D map shows it: its own link, or one to our credits page. */
function credit(attribution?: string | null): string {
    if (attribution?.includes('<a ')) return attribution;
    return `<a href="https://map.chief.app/credits" target="_blank">${attribution || '© building data'}</a>`;
}

/** `matrix` × a move to (x, y) × a scale, column by column. */
function moveAndScale(m: ArrayLike<number>, x: number, y: number, scaleXy: number, scaleZ: number): Float32Array {
    const out = new Float32Array(16);
    for (let row = 0; row < 4; row++) {
        out[row] = m[row] * scaleXy;
        out[4 + row] = m[4 + row] * scaleXy;
        out[8 + row] = m[8 + row] * scaleZ;
        out[12 + row] = m[row] * x + m[4 + row] * y + m[12 + row];
    }
    return out;
}

const colors = new globalThis.Map<string, Float32Array>();

/** Any CSS colour, as the browser reads it, in linear light. */
function linearColor(css: string): Float32Array {
    let linear = colors.get(css);
    if (!linear) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.fillStyle = DEFAULT_COLOR; // stays when `css` is not a colour
        context.fillStyle = css;
        context.fillRect(0, 0, 1, 1);
        linear = Float32Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), (v) => (v / 255) ** 2.2);
        colors.set(css, linear);
    }
    return linear;
}

function link(gl: WebGL2RenderingContext): WebGLProgram {
    const program = gl.createProgram();
    for (const [type, source] of [
        [gl.VERTEX_SHADER, VERTEX_SHADER],
        [gl.FRAGMENT_SHADER, FRAGMENT_SHADER],
    ] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`mapchief: 3D buildings can't be drawn here: ${gl.getProgramInfoLog(program)}`);
    }
    return program;
}

/** Buildings render under the basemap's labels. */
function firstSymbolLayerId(map: MaplibreMap): string | undefined {
    return map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
}
