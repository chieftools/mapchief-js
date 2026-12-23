/**
 * `@chieftools/mapchief/weather` — weather layers on either map `createMap()` returns.
 *
 * The data and the look are [Vane](https://github.com/Rijwind/vane)'s
 * (`@rijwind/vane`: the `.vane` reader, colour ramps and five render modes).
 * Vane's own layers draw with WebGL on a MapLibre map; rijwind-gl draws with
 * WebGPU, so this module has the three GPU modes — colormap, particles,
 * arrows — again as WebGPU custom layers, with Vane's options and methods.
 * The two modes that are plain style layers (contours, values) are Vane's on
 * both maps.
 *
 * ```ts
 * import { createMap } from "@chieftools/mapchief/gl";
 * import { weatherLayers } from "@chieftools/mapchief/weather";
 * import { VaneDataset, TEMPERATURE_STOPS } from "@rijwind/vane";
 *
 * const created = await createMap({ container: "map", center: [5.3, 52.2], zoom: 6 });
 * const W = await weatherLayers(created);       // WebGPU on the engine, Vane's WebGL on MapLibre
 * const dataset = await VaneDataset.openLatest("https://…/knmi_harmonie_nl_latest.json");
 * const temperature = new W.ColormapLayer({ id: "temperature", dataset, variable: "temperature",
 *                                           colormap: TEMPERATURE_STOPS, clim: [-30, 45], opacity: 0.7 });
 * created.map.addLayer(temperature);
 * temperature.setTimestep(3.5);
 * ```
 *
 * `@rijwind/vane` is an optional peer dependency: install it next to the SDK
 * when you use this module.
 *
 * On the engine the layers draw after the map's own layers and before labels,
 * icons and circles, on the ground plane (pitch and bearing included); one
 * world, not on the globe. Fields go to the GPU as the file's own 16-bit
 * values and are interpolated in the shader, so nodata stays exact.
 */

// ── what this module needs of Vane (structural: no import of its types) ──────

export type WeatherField = {
    data: Int16Array;
    width: number;
    height: number;
    /** physical = raw × scale + offset */
    scale: number;
    offset: number;
    nodata: number;
};
export type WeatherColormap = string | Array<[number, string]>;
export type WeatherDataset = {
    meta: { bbox: [number, number, number, number]; timesteps: string[] };
    variableMeta(name: string): { default_colormap?: string; default_clim?: [number, number] };
    vectorGroup(name: string): { u: string; v: string };
    getField(variable: string, timestep: number): Promise<WeatherField>;
};

type VaneModule = {
    buildLut(colormap: WeatherColormap, clim: [number, number]): Uint8Array;
    ColormapLayer: unknown;
    ParticlesLayer: unknown;
    ArrowsLayer: unknown;
    ContoursLayer: unknown;
    ValuesLayer: unknown;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
// WebGPU objects, loosely typed: the SDK does not depend on @webgpu/types.
type GpuDevice = any;
type GpuTexture = any;
type GpuBuffer = any;
type GpuPass = any;
type GpuEncoder = any;
/** What the engine hands a custom layer each frame (see "Custom layers" in the docs). */
type FrameArgs = {
    device: GpuDevice;
    relativeMatrix: number[];
    origin: number[];
    size: [number, number];
    cssSize: [number, number];
    pixelRatio?: number;
    time?: number;
};
/** The engine map, as far as the layers use it. */
type EngineMap = {
    triggerRepaint(): unknown;
    on(type: string, fn: () => void): unknown;
    off(type: string, fn: () => void): unknown;
    project(lngLat: [number, number]): { x: number; y: number };
    getCenter(): { lng: number; lat: number };
    getBounds(): { getWest(): number; getSouth(): number; getEast(): number; getNorth(): number };
};
/* eslint-enable @typescript-eslint/no-explicit-any */

// ── helpers (pure: unit-tested) ─────────────────────────────────────────────

/** Web-mercator's latitude limit; global datasets have bboxes to ±90. */
export const MAX_MERCATOR_LAT = 85.051129;

/** Web-mercator [0,1] coordinates of a lon/lat (x east, y south), latitude clamped to the mercator limit. */
export function mercator(lon: number, lat: number): [number, number] {
    const clamped = Math.min(Math.max(lat, -MAX_MERCATOR_LAT), MAX_MERCATOR_LAT);
    const x = (lon + 180) / 360;
    const y = (1 - Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360)) / Math.PI) / 2;
    return [x, y];
}

/** The two whole timesteps around a fractional one, and where between them it lies. */
export function bracket(timestep: number, count: number): { t0: number; t1: number; frac: number } {
    const clamped = Math.min(Math.max(timestep, 0), count - 1);
    const t0 = Math.floor(clamped);
    const t1 = Math.min(t0 + 1, count - 1);
    return { t0, t1, frac: t1 === t0 ? 0 : clamped - t0 };
}

/** The value range explicit colour stops cover (Vane's default clim for them). */
export function stopsRange(stops: Array<[number, string]>): [number, number] {
    const values = stops.map(([v]) => v);
    return [Math.min(...values), Math.max(...values)];
}

/** A small seeded generator (mulberry32): the same seed gives the same particles. */
export function seededRandom(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** How much of the particle field is drawn: all of it while ≳ 7 grid cells span the view, a fifth once one cell fills it. */
export function particleKeep(viewLonSpan: number, bboxLonSpan: number, gridWidth: number): number {
    if (gridWidth <= 1) return 1;
    const cellsAcross = Math.abs(viewLonSpan) / (bboxLonSpan / gridWidth);
    const t = Math.min(Math.max((cellsAcross - 1.5) / (7 - 1.5), 0), 1);
    return 0.2 + 0.8 * (t * t * (3 - 2 * t));
}

/**
 * The grid points arrows are drawn at for a view (Vane's strided grid): `stride` grid cells apart so neighbours are
 * at least `spacing` px from each other; returned as grid uv pairs.
 */
export function arrowAnchors(
    grid: [number, number],
    bbox: [number, number, number, number],
    view: { west: number; south: number; east: number; north: number },
    cellPx: number,
    spacing: number,
): Float32Array {
    const [width, height] = grid;
    const [west, south, east, north] = bbox;
    const lonStep = (east - west) / (width - 1);
    const latStep = (north - south) / (height - 1);
    const stride = Math.max(1, Math.ceil(spacing / (cellPx || 1)));
    const j0 = Math.max(0, Math.floor((view.west - west) / lonStep) - stride);
    const j1 = Math.min(width - 1, Math.ceil((view.east - west) / lonStep) + stride);
    const i0 = Math.max(0, Math.floor((north - view.north) / latStep) - stride);
    const i1 = Math.min(height - 1, Math.ceil((north - view.south) / latStep) + stride);
    const anchors: number[] = [];
    for (let i = Math.ceil(i0 / stride) * stride; i <= i1; i += stride) {
        for (let j = Math.ceil(j0 / stride) * stride; j <= j1; j += stride) {
            anchors.push(j / (width - 1), i / (height - 1));
        }
    }
    return new Float32Array(anchors);
}

/** Two fields interleaved for a two-channel texture (u, v per grid point). */
export function interleave(u: WeatherField, v: WeatherField): Int16Array {
    const out = new Int16Array(u.width * u.height * 2);
    for (let i = 0; i < u.width * u.height; i++) {
        out[i * 2] = u.data[i]!;
        out[i * 2 + 1] = v.data[i]!;
    }
    return out;
}

// ── WGSL shared by the layers ───────────────────────────────────────────────

/** Bilinear interpolation of a 16-bit field as the GPU's own linear filter does it on Vane's float textures
 *  (texel centres at half pixels, edges clamped), with the file's nodata value kept exact: a sample that touches a
 *  nodata grid point is nodata. `so` = (scale, offset, nodata, _). */
const FIELD_WGSL = /* wgsl */ `
const PI: f32 = 3.141592653589793;
fn merc_to_lat(y: f32) -> f32 { return degrees(2.0 * atan(exp(PI * (1.0 - 2.0 * y))) - PI * 0.5); }
fn grid_uv(merc: vec2<f32>, bbox: vec4<f32>) -> vec2<f32> {
  let lon = merc.x * 360.0 - 180.0;
  let lat = merc_to_lat(merc.y);
  return vec2<f32>((lon - bbox.x) / (bbox.z - bbox.x), (bbox.w - lat) / (bbox.w - bbox.y));
}
struct Taps { i: vec2<i32>, j: vec2<i32>, f: vec2<f32> }
fn taps(size_u: vec2<u32>, uv: vec2<f32>) -> Taps {
  let size = vec2<i32>(size_u);
  let p = uv * vec2<f32>(size) - vec2<f32>(0.5);
  let fl = floor(p);
  let i = vec2<i32>(fl);
  return Taps(clamp(i, vec2<i32>(0), size - vec2<i32>(1)), clamp(i + vec2<i32>(1), vec2<i32>(0), size - vec2<i32>(1)), p - fl);
}
// One-channel field: (value, 1) or (0, 0) for nodata.
fn field1(t: texture_2d<i32>, uv: vec2<f32>, so: vec4<f32>) -> vec2<f32> {
  let k = taps(textureDimensions(t), uv);
  let a = textureLoad(t, vec2<i32>(k.i.x, k.i.y), 0).r;
  let b = textureLoad(t, vec2<i32>(k.j.x, k.i.y), 0).r;
  let c = textureLoad(t, vec2<i32>(k.i.x, k.j.y), 0).r;
  let d = textureLoad(t, vec2<i32>(k.j.x, k.j.y), 0).r;
  let nd = i32(so.z);
  if (a == nd || b == nd || c == nd || d == nd) { return vec2<f32>(0.0, 0.0); }
  let v = mix(mix(f32(a), f32(b), k.f.x), mix(f32(c), f32(d), k.f.x), k.f.y);
  return vec2<f32>(v * so.x + so.y, 1.0);
}
// Two-channel field (u, v): (u, v, 1), or (0, 0, 0) where a grid point of it is nodata — unless \`zero\`, which reads
// nodata as calm air (Vane's particles).
fn field2(t: texture_2d<i32>, uv: vec2<f32>, su: vec4<f32>, sv: vec4<f32>, zero: bool) -> vec3<f32> {
  let k = taps(textureDimensions(t), uv);
  var w: array<vec2<i32>, 4>;
  w[0] = textureLoad(t, vec2<i32>(k.i.x, k.i.y), 0).rg;
  w[1] = textureLoad(t, vec2<i32>(k.j.x, k.i.y), 0).rg;
  w[2] = textureLoad(t, vec2<i32>(k.i.x, k.j.y), 0).rg;
  w[3] = textureLoad(t, vec2<i32>(k.j.x, k.j.y), 0).rg;
  var p: array<vec2<f32>, 4>;
  for (var n = 0; n < 4; n++) {
    let bad = vec2<bool>(w[n].x == i32(su.z), w[n].y == i32(sv.z));
    if (!zero && (bad.x || bad.y)) { return vec3<f32>(0.0); }
    p[n] = vec2<f32>(select(f32(w[n].x) * su.x + su.y, 0.0, bad.x), select(f32(w[n].y) * sv.x + sv.y, 0.0, bad.y));
  }
  let v = mix(mix(p[0], p[1], k.f.x), mix(p[2], p[3], k.f.x), k.f.y);
  return vec3<f32>(v, 1.0);
}`;

const PREMULTIPLIED = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
const COLOR_FORMAT = 'rgba8unorm';
const USAGE = { COPY_DST: 0x02, TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10, UNIFORM: 0x40, VERTEX: 0x20, STORAGE: 0x80 };
const BUFFER = { COPY_DST: 0x08, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80 };

function fieldTexture(device: GpuDevice, old: GpuTexture | null, data: Int16Array, width: number, height: number, channels: 1 | 2): GpuTexture {
    old?.destroy();
    const texture = device.createTexture({
        size: [width, height],
        format: channels === 1 ? 'r16sint' : 'rg16sint',
        usage: USAGE.TEXTURE_BINDING | USAGE.COPY_DST,
    });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: width * 2 * channels, rowsPerImage: height }, [width, height]);
    return texture;
}
function lutTexture(device: GpuDevice, old: GpuTexture | null, lut: Uint8Array): GpuTexture {
    old?.destroy();
    const texture = device.createTexture({ size: [256, 1], format: COLOR_FORMAT, usage: USAGE.TEXTURE_BINDING | USAGE.COPY_DST });
    device.queue.writeTexture({ texture }, lut, { bytesPerRow: 1024, rowsPerImage: 1 }, [256, 1]);
    return texture;
}
const scaleOffset = (f: WeatherField): number[] => [f.scale, f.offset, f.nodata, 0];

// ── the layers ──────────────────────────────────────────────────────────────

export type ColormapLayerOptions = {
    id: string;
    dataset: WeatherDataset;
    variable: string;
    /** May be fractional: the surface interpolates between the two steps around it. */
    timestep?: number;
    colormap?: WeatherColormap;
    /** The value range mapped over the colormap. */
    clim?: [number, number];
    opacity?: number;
};
export type ParticlesLayerOptions = {
    id: string;
    dataset: WeatherDataset;
    /** Vector group (default "wind"). */
    variable?: string;
    timestep?: number;
    /** Particle count is the square of this (default 72; 52 on touch devices). */
    resolution?: number;
    /** On-screen px per second per m/s (default 6). */
    speedScale?: number;
    /** Speed range (m/s) mapped over the colormap (default [0, 20]). */
    speedRange?: [number, number];
    colormap?: WeatherColormap;
    opacity?: number;
    /** Trail kept per frame, 0..1 (default 0.95). */
    fade?: number;
    particleSize?: number;
    /** A seed makes the particles repeatable (tests, recordings); without one they are random. */
    seed?: number;
};
export type ArrowsLayerOptions = {
    id: string;
    dataset: WeatherDataset;
    variable?: string;
    timestep?: number;
    /** Least distance between arrows on screen, px (default 56). */
    spacing?: number;
    /** Arrow size at full speed, px (default 28). */
    size?: number;
    speedRange?: [number, number];
    colormap?: WeatherColormap;
    opacity?: number;
    /** Arrows below this speed (m/s) are left out (default 0.4). */
    minSpeed?: number;
};

const DEFAULT_PARTICLE_COLORMAP: WeatherColormap = [[0, '#cbd5e1b3'], [0.6, '#f8fafcd9'], [1, '#ffffffff']];
const DEFAULT_ARROW_COLORMAP: WeatherColormap = [[0, '#e2e8f0cc'], [0.5, '#fde047'], [1, '#f87171']];

/** The WebGPU layer classes, bound to Vane's colour ramps (`buildLut`). */
function engineLayers(vane: VaneModule) {
    /** `colormap`: one scalar field as a coloured surface, sliding between timesteps. */
    class ColormapLayer {
        readonly id: string;
        readonly type = 'custom' as const;
        private readonly dataset: WeatherDataset;
        private readonly variable: string;
        private colormap: WeatherColormap;
        private clim: [number, number];
        private opacity: number;
        private timestep: number;
        private map: EngineMap | null = null;
        private device: GpuDevice = null;
        private pipeline: unknown = null;
        private ubuf: GpuBuffer = null;
        private textures: [GpuTexture, GpuTexture] = [null, null];
        private lut: GpuTexture = null;
        private bind: unknown = null;
        private fields: [WeatherField, WeatherField] | null = null;
        private lutDirty = true;
        private generation = 0;
        private loaded: [number, number] = [-1, -1];
        private frac = 0;

        constructor(options: ColormapLayerOptions) {
            this.id = options.id;
            this.dataset = options.dataset;
            this.variable = options.variable;
            this.timestep = options.timestep ?? 0;
            this.opacity = options.opacity ?? 1;
            const meta = this.dataset.variableMeta(this.variable);
            this.colormap = options.colormap ?? meta.default_colormap ?? 'viridis';
            this.clim = options.clim ?? meta.default_clim ?? (typeof this.colormap !== 'string' ? stopsRange(this.colormap) : [0, 1]);
        }

        onAdd(map: EngineMap, device: GpuDevice): void {
            this.map = map;
            this.device = device;
            const module = device.createShaderModule({
                code: /* wgsl */ `${FIELD_WGSL}
struct U { m: mat4x4<f32>, rel: vec4<f32>, merc: vec4<f32>, bbox: vec4<f32>, p: vec4<f32>, f0: vec4<f32>, f1: vec4<f32> }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var tex0: texture_2d<i32>;
@group(0) @binding(2) var tex1: texture_2d<i32>;
@group(0) @binding(3) var lut: texture_2d<f32>;
@group(0) @binding(4) var lut_s: sampler;
struct V { @builtin(position) pos: vec4<f32>, @location(0) merc: vec2<f32> }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  var q = array<vec2<f32>, 6>(vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(1.0, 1.0));
  let uv = q[i];
  var o: V;
  o.merc = mix(u.merc.xy, u.merc.zw, uv);
  o.pos = u.m * vec4<f32>(mix(u.rel.xy, u.rel.zw, uv), 0.0, 1.0);
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4<f32> {
  let uv = grid_uv(i.merc, u.bbox);
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) { discard; }
  let a = field1(tex0, uv, u.f0);
  let b = field1(tex1, uv, u.f1);
  if (a.y < 0.5 && b.y < 0.5) { discard; }
  var value = mix(a.x, b.x, u.p.w);
  if (a.y < 0.5) { value = b.x; } else if (b.y < 0.5) { value = a.x; }
  let t = clamp((value - u.p.x) / (u.p.y - u.p.x), 0.0, 1.0);
  let c = textureSampleLevel(lut, lut_s, vec2<f32>(t, 0.5), 0.0);
  let alpha = c.a * u.p.z;
  return vec4<f32>(c.rgb * alpha, alpha);
}`,
            });
            this.pipeline = device.createRenderPipeline({
                layout: 'auto',
                vertex: { module, entryPoint: 'vs' },
                fragment: { module, entryPoint: 'fs', targets: [{ format: COLOR_FORMAT, blend: PREMULTIPLIED }] },
                primitive: { topology: 'triangle-list' },
            });
            this.ubuf = device.createBuffer({ size: 160, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.textures = [null, null];
            this.lut = null;
            this.bind = null;
            this.lutDirty = true;
            // After a device loss: the frame that was showing comes back at once.
            if (this.fields) this.upload(this.fields);
            else void this.load(this.timestep);
        }

        onRemove(): void {
            for (const t of this.textures) t?.destroy();
            this.lut?.destroy();
            this.ubuf?.destroy();
            this.textures = [null, null];
            this.lut = null;
            this.device = null;
            this.map = null;
            this.bind = null;
            this.fields = null;
            this.loaded = [-1, -1];
        }

        /** The timestep shown (fractional); the frame on screen stays until the new one is in. */
        setTimestep(timestep: number): void {
            this.timestep = timestep;
            void this.load(timestep);
        }
        setOpacity(opacity: number): void {
            this.opacity = opacity;
            this.map?.triggerRepaint();
        }
        setColormap(colormap: WeatherColormap, clim?: [number, number]): void {
            this.colormap = colormap;
            if (clim) this.clim = clim;
            else if (typeof colormap !== 'string') this.clim = stopsRange(colormap);
            this.lutDirty = true;
            this.map?.triggerRepaint();
        }

        private async load(timestep: number): Promise<void> {
            const { t0, t1, frac } = bracket(timestep, this.dataset.meta.timesteps.length);
            if (this.loaded[0] === t0 && this.loaded[1] === t1) {
                this.frac = frac;
                this.map?.triggerRepaint();
                return;
            }
            const generation = ++this.generation;
            let fields: [WeatherField, WeatherField];
            try {
                fields = await Promise.all([this.dataset.getField(this.variable, t0), this.dataset.getField(this.variable, t1)]);
            } catch (err) {
                console.error(`weather: ${this.id}: failed to load timesteps ${t0}..${t1}:`, err);
                return;
            }
            if (generation !== this.generation || !this.device) return;
            this.loaded = [t0, t1];
            this.upload(fields);
        }

        private upload(fields: [WeatherField, WeatherField]): void {
            const device = this.device;
            this.fields = fields;
            this.textures = [
                fieldTexture(device, this.textures[0], fields[0].data, fields[0].width, fields[0].height, 1),
                fieldTexture(device, this.textures[1], fields[1].data, fields[1].width, fields[1].height, 1),
            ];
            this.frac = Math.min(Math.max(this.timestep - this.loaded[0], 0), 1);
            this.bind = null;
            this.map?.triggerRepaint();
        }

        render(pass: GpuPass, args: FrameArgs): void {
            const device = this.device;
            if (!device || !this.fields || !this.textures[0]) return;
            if (this.lutDirty || !this.lut) {
                this.lut = lutTexture(device, this.lut, vane.buildLut(this.colormap, this.clim));
                this.lutDirty = false;
                this.bind = null;
            }
            this.bind ??= device.createBindGroup({
                layout: (this.pipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.ubuf } },
                    { binding: 1, resource: this.textures[0].createView() },
                    { binding: 2, resource: this.textures[1].createView() },
                    { binding: 3, resource: this.lut.createView() },
                    { binding: 4, resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) },
                ],
            });
            const [west, south, east, north] = this.dataset.meta.bbox;
            const [x0, y0] = mercator(west, north);
            const [x1, y1] = mercator(east, south);
            const [ox, oy] = args.origin as [number, number];
            const u = new Float32Array(40);
            u.set(args.relativeMatrix, 0);
            u.set([x0 - ox, y0 - oy, x1 - ox, y1 - oy], 16);
            u.set([x0, y0, x1, y1], 20);
            u.set([west, south, east, north], 24);
            u.set([this.clim[0], this.clim[1], this.opacity, this.frac], 28);
            u.set(scaleOffset(this.fields[0]), 32);
            u.set(scaleOffset(this.fields[1]), 36);
            device.queue.writeBuffer(this.ubuf, 0, u);
            pass.setPipeline(this.pipeline);
            pass.setBindGroup(0, this.bind);
            pass.draw(6);
        }
    }

    /** `particles`: the wind as moving particles with fading trails. */
    class ParticlesLayer {
        readonly id: string;
        readonly type = 'custom' as const;
        private readonly dataset: WeatherDataset;
        private readonly group: string;
        private readonly res: number;
        private readonly speedScale: number;
        private readonly speedRange: [number, number];
        private readonly colormap: WeatherColormap;
        private readonly fade: number;
        private readonly particleSize: number;
        private readonly random: () => number;
        private opacity: number;
        private timestep: number;
        private map: EngineMap | null = null;
        private device: GpuDevice = null;
        private update: unknown = null;
        private draw: unknown = null;
        private blit: unknown = null;
        private state: GpuBuffer = null;
        private ubuf: GpuBuffer = null;
        private fadeBuf: GpuBuffer = null;
        private opacityBuf: GpuBuffer = null;
        private wind: [GpuTexture, GpuTexture] = [null, null];
        private lut: GpuTexture = null;
        private trails: [GpuTexture, GpuTexture] | null = null;
        private trailSize: [number, number] = [0, 0];
        private trailsValid = false;
        private sampler: unknown = null;
        private fields: [WeatherField, WeatherField, WeatherField, WeatherField] | null = null;
        private generation = 0;
        private loaded: [number, number] = [-1, -1];
        private frac = 0;
        private lastFrame = 0;
        private readonly clearTrails = () => {
            this.trailsValid = false;
        };

        constructor(options: ParticlesLayerOptions) {
            this.id = options.id;
            this.dataset = options.dataset;
            this.group = options.variable ?? 'wind';
            this.timestep = options.timestep ?? 0;
            const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
            this.res = options.resolution ?? (coarse ? 52 : 72);
            this.speedScale = options.speedScale ?? 6;
            this.speedRange = options.speedRange ?? [0, 20];
            this.colormap = options.colormap ?? DEFAULT_PARTICLE_COLORMAP;
            this.opacity = options.opacity ?? 0.9;
            this.fade = options.fade ?? 0.95;
            this.particleSize = options.particleSize ?? 1.6;
            this.random = options.seed === undefined ? Math.random : seededRandom(options.seed);
        }

        onAdd(map: EngineMap, device: GpuDevice): void {
            this.map = map;
            this.device = device;
            const common = /* wgsl */ `${FIELD_WGSL}
struct P { x: f32, y: f32, speed: f32, alive: f32 }
struct U {
  view: vec4<f32>, bbox: vec4<f32>,
  su0: vec4<f32>, sv0: vec4<f32>, su1: vec4<f32>, sv1: vec4<f32>,
  a: vec4<f32>,   // viewport px (xy), speed scale, dt
  b: vec4<f32>,   // rand, drop, drop per speed, frac
  c: vec4<f32>,   // particle size px, res, keep, _
  d: vec4<f32>,   // speed range (xy)
}`;
            const updateModule = device.createShaderModule({
                code: /* wgsl */ `${common}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read_write> particles: array<P>;
@group(0) @binding(2) var wind0: texture_2d<i32>;
@group(0) @binding(3) var wind1: texture_2d<i32>;
fn rand(co: vec2<f32>) -> f32 { return fract(sin(dot(co, vec2<f32>(12.9898, 78.233))) * 43758.5453); }
// Wind (m/s) at a viewport position: xy, and z = 1 on the data.
fn sample_wind(p: vec2<f32>) -> vec3<f32> {
  let uv = grid_uv(mix(u.view.xy, u.view.zw, p), u.bbox);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return vec3<f32>(0.0); }
  let w = mix(field2(wind0, uv, u.su0, u.sv0, true).xy, field2(wind1, uv, u.su1, u.sv1, true).xy, u.b.w);
  return vec3<f32>(w, 1.0);
}
@compute @workgroup_size(64) fn cs(@builtin(global_invocation_id) id: vec3<u32>) {
  let n = u32(u.c.y) * u32(u.c.y);
  if (id.x >= n) { return; }
  let res = u32(u.c.y);
  let cell = (vec2<f32>(f32(id.x % res), f32(id.x / res)) + vec2<f32>(0.5)) / f32(res);
  let pos = vec2<f32>(particles[id.x].x, particles[id.x].y);
  let w = sample_wind(pos);
  let speed = length(w.xy);
  var np = pos + vec2<f32>(w.x, -w.y) * u.a.z * u.a.w / u.a.xy;
  let seed = (pos + cell) * u.b.x;
  if (w.z < 0.5 || np.x < 0.0 || np.y < 0.0 || np.x > 1.0 || np.y > 1.0 || rand(seed) < u.b.y + speed * u.b.z) {
    np = vec2<f32>(rand(seed + vec2<f32>(1.3)), rand(seed + vec2<f32>(2.1)));
  }
  let wn = sample_wind(np);
  particles[id.x] = P(np.x, np.y, length(wn.xy), wn.z);
}`,
            });
            const drawModule = device.createShaderModule({
                code: /* wgsl */ `${common}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> particles: array<P>;
@group(0) @binding(2) var lut: texture_2d<f32>;
@group(0) @binding(3) var lut_s: sampler;
struct V { @builtin(position) pos: vec4<f32>, @location(0) q: vec2<f32>, @location(1) speed: f32 }
fn hash(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(12.9898, 78.233))) * 43758.5453); }
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
  var q = array<vec2<f32>, 6>(vec2(-0.5, -0.5), vec2(0.5, -0.5), vec2(-0.5, 0.5), vec2(-0.5, 0.5), vec2(0.5, -0.5), vec2(0.5, 0.5));
  var o: V;
  let res = u32(u.c.y);
  let p = particles[ii];
  // A fixed share of the particles when zoomed past the data's resolution; off-data particles are not drawn.
  if (hash(vec2<f32>(f32(ii % res), f32(ii / res))) >= u.c.z || p.alive < 0.5) {
    o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return o;
  }
  o.q = q[vi];
  o.speed = p.speed;
  // The state is the viewport itself (x right, y down).
  o.pos = vec4<f32>(p.x * 2.0 - 1.0 + q[vi].x * u.c.x * 2.0 / u.a.x, 1.0 - p.y * 2.0 + q[vi].y * u.c.x * 2.0 / u.a.y, 0.0, 1.0);
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4<f32> {
  if (dot(i.q, i.q) > 0.25) { discard; }
  let t = clamp((i.speed - u.d.x) / (u.d.y - u.d.x), 0.0, 1.0);
  let c = textureSampleLevel(lut, lut_s, vec2<f32>(t, 0.5), 0.0);
  return vec4<f32>(c.rgb * c.a, c.a);
}`,
            });
            const blitModule = device.createShaderModule({
                code: /* wgsl */ `
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> alpha: vec4<f32>;
struct V { @builtin(position) pos: vec4<f32> }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  var q = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: V;
  o.pos = vec4<f32>(q[i], 0.0, 1.0);
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4<f32> {
  return textureLoad(tex, vec2<i32>(i.pos.xy), 0) * alpha.x;
}`,
            });
            this.update = device.createComputePipeline({ layout: 'auto', compute: { module: updateModule, entryPoint: 'cs' } });
            this.draw = device.createRenderPipeline({
                layout: 'auto',
                vertex: { module: drawModule, entryPoint: 'vs' },
                fragment: { module: drawModule, entryPoint: 'fs', targets: [{ format: COLOR_FORMAT, blend: PREMULTIPLIED }] },
                primitive: { topology: 'triangle-list' },
            });
            this.blit = device.createRenderPipeline({
                layout: 'auto',
                vertex: { module: blitModule, entryPoint: 'vs' },
                fragment: { module: blitModule, entryPoint: 'fs', targets: [{ format: COLOR_FORMAT, blend: PREMULTIPLIED }] },
                primitive: { topology: 'triangle-list' },
            });
            const n = this.res * this.res;
            const initial = new Float32Array(n * 4);
            for (let i = 0; i < n; i++) {
                initial[i * 4] = this.random();
                initial[i * 4 + 1] = this.random();
            }
            this.state = device.createBuffer({ size: initial.byteLength, usage: BUFFER.STORAGE | BUFFER.COPY_DST });
            device.queue.writeBuffer(this.state, 0, initial);
            this.ubuf = device.createBuffer({ size: 160, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.fadeBuf = device.createBuffer({ size: 16, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.opacityBuf = device.createBuffer({ size: 16, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
            this.lut = lutTexture(device, null, vane.buildLut(this.colormap, [0, 1]));
            this.wind = [null, null];
            this.trails = null;
            this.trailsValid = false;
            this.lastFrame = 0;
            if (this.fields) this.upload(this.fields);
            else void this.load(this.timestep);
            map.on('move', this.clearTrails);
        }

        onRemove(): void {
            this.map?.off('move', this.clearTrails);
            for (const t of [...this.wind, this.lut, ...(this.trails ?? [])]) t?.destroy();
            for (const b of [this.state, this.ubuf, this.fadeBuf, this.opacityBuf]) b?.destroy();
            this.wind = [null, null];
            this.trails = null;
            this.device = null;
            this.map = null;
            this.fields = null;
            this.loaded = [-1, -1];
        }

        setTimestep(timestep: number): void {
            this.timestep = timestep;
            void this.load(timestep);
        }
        setOpacity(opacity: number): void {
            this.opacity = opacity;
            this.map?.triggerRepaint();
        }

        private async load(timestep: number): Promise<void> {
            const { t0, t1, frac } = bracket(timestep, this.dataset.meta.timesteps.length);
            if (this.loaded[0] === t0 && this.loaded[1] === t1) {
                this.frac = frac;
                this.map?.triggerRepaint();
                return;
            }
            const generation = ++this.generation;
            let fields: [WeatherField, WeatherField, WeatherField, WeatherField];
            try {
                const { u, v } = this.dataset.vectorGroup(this.group);
                fields = await Promise.all([this.dataset.getField(u, t0), this.dataset.getField(v, t0), this.dataset.getField(u, t1), this.dataset.getField(v, t1)]);
            } catch (err) {
                console.error(`weather: ${this.id}: failed to load timesteps ${t0}..${t1}:`, err);
                return;
            }
            if (generation !== this.generation || !this.device) return;
            this.loaded = [t0, t1];
            this.upload(fields);
        }

        private upload(fields: [WeatherField, WeatherField, WeatherField, WeatherField]): void {
            const [u0, v0, u1, v1] = (this.fields = fields);
            this.wind = [
                fieldTexture(this.device, this.wind[0], interleave(u0, v0), u0.width, u0.height, 2),
                fieldTexture(this.device, this.wind[1], interleave(u1, v1), u1.width, u1.height, 2),
            ];
            this.frac = Math.min(Math.max(this.timestep - this.loaded[0], 0), 1);
            this.map?.triggerRepaint();
        }

        private ensureTrails(size: [number, number]): void {
            if (this.trails && this.trailSize[0] === size[0] && this.trailSize[1] === size[1]) return;
            for (const t of this.trails ?? []) t.destroy();
            const make = () => this.device.createTexture({ size, format: COLOR_FORMAT, usage: USAGE.TEXTURE_BINDING | USAGE.RENDER_ATTACHMENT });
            this.trails = [make(), make()];
            this.trailSize = [size[0], size[1]];
            this.trailsValid = false;
        }

        prerender(encoder: GpuEncoder, args: FrameArgs): void {
            const device = this.device;
            const map = this.map;
            if (!device || !map || !this.fields || !this.wind[0]) return;
            const now = args.time ?? performance.now();
            const dt = this.lastFrame ? Math.min(Math.max((now - this.lastFrame) / 1000, 0), 0.1) : 1 / 60;
            this.lastFrame = now;
            const size: [number, number] = [args.size[0], args.size[1]];
            this.ensureTrails(size);
            const [west, south, east, north] = this.dataset.meta.bbox;
            const bounds = map.getBounds();
            const [vx0, vy0] = mercator(bounds.getWest(), bounds.getNorth());
            const [vx1, vy1] = mercator(bounds.getEast(), bounds.getSouth());
            const keep = particleKeep(bounds.getEast() - bounds.getWest(), east - west, this.fields[0].width);
            const [u0, v0, u1, v1] = this.fields;
            const u = new Float32Array(40);
            u.set([vx0, vy0, vx1, vy1], 0);
            u.set([west, south, east, north], 4);
            u.set(scaleOffset(u0), 8);
            u.set(scaleOffset(v0), 12);
            u.set(scaleOffset(u1), 16);
            u.set(scaleOffset(v1), 20);
            // Vane's speed is in drawing-buffer px (CSS px × pixel ratio); the target may be supersampled on top.
            const supersample = size[0] / (args.cssSize[0] * (args.pixelRatio ?? 1));
            u.set([size[0], size[1], this.speedScale * supersample, dt], 24);
            u.set([this.random() * 100 + 1, 0.003, 0.00015, this.frac], 28);
            u.set([this.particleSize * (size[0] / args.cssSize[0]), this.res, keep, 0], 32);
            u.set([this.speedRange[0], this.speedRange[1], 0, 0], 36);
            device.queue.writeBuffer(this.ubuf, 0, u);
            device.queue.writeBuffer(this.fadeBuf, 0, new Float32Array([this.fade, 0, 0, 0]));
            const layout = (p: unknown) => (p as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0);

            // 1. The particles move with the wind.
            const compute = encoder.beginComputePass();
            compute.setPipeline(this.update);
            compute.setBindGroup(0, device.createBindGroup({
                layout: layout(this.update),
                entries: [
                    { binding: 0, resource: { buffer: this.ubuf } },
                    { binding: 1, resource: { buffer: this.state } },
                    { binding: 2, resource: this.wind[0].createView() },
                    { binding: 3, resource: this.wind[1].createView() },
                ],
            }));
            compute.dispatchWorkgroups(Math.ceil((this.res * this.res) / 64));
            compute.end();

            // 2. The trail: last frame's, faded, then the particles where they are now.
            const [prev, next] = this.trails!;
            const pass = encoder.beginRenderPass({
                colorAttachments: [{ view: next.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
            });
            if (this.trailsValid) {
                pass.setPipeline(this.blit);
                pass.setBindGroup(0, device.createBindGroup({
                    layout: layout(this.blit),
                    entries: [{ binding: 0, resource: prev.createView() }, { binding: 1, resource: { buffer: this.fadeBuf } }],
                }));
                pass.draw(3);
            }
            pass.setPipeline(this.draw);
            pass.setBindGroup(0, device.createBindGroup({
                layout: layout(this.draw),
                entries: [
                    { binding: 0, resource: { buffer: this.ubuf } },
                    { binding: 1, resource: { buffer: this.state } },
                    { binding: 2, resource: this.lut.createView() },
                    { binding: 3, resource: this.sampler },
                ],
            }));
            pass.draw(6, this.res * this.res);
            pass.end();
            this.trails = [next, prev];
            this.trailsValid = true;
        }

        render(pass: GpuPass): void {
            const device = this.device;
            if (!device || !this.trails || !this.trailsValid) return;
            device.queue.writeBuffer(this.opacityBuf, 0, new Float32Array([this.opacity, 0, 0, 0]));
            pass.setPipeline(this.blit);
            pass.setBindGroup(0, device.createBindGroup({
                layout: (this.blit as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
                entries: [{ binding: 0, resource: this.trails[0].createView() }, { binding: 1, resource: { buffer: this.opacityBuf } }],
            }));
            pass.draw(3);
            // The field keeps moving.
            this.map?.triggerRepaint();
        }
    }

    /** `arrows`: the wind as arrows on the data's own grid, thinned to the view. */
    class ArrowsLayer {
        readonly id: string;
        readonly type = 'custom' as const;
        private readonly dataset: WeatherDataset;
        private readonly group: string;
        private readonly spacing: number;
        private readonly size: number;
        private readonly speedRange: [number, number];
        private readonly colormap: WeatherColormap;
        private readonly minSpeed: number;
        private opacity: number;
        private timestep: number;
        private map: EngineMap | null = null;
        private device: GpuDevice = null;
        private pipeline: unknown = null;
        private ubuf: GpuBuffer = null;
        private glyph: GpuBuffer = null;
        private instances: GpuBuffer = null;
        private instanceCount = 0;
        private wind: GpuTexture = null;
        private lut: GpuTexture = null;
        private sampler: unknown = null;
        private fields: [WeatherField, WeatherField] | null = null;
        private generation = 0;
        private readonly onMove = () => this.updateAnchors();

        constructor(options: ArrowsLayerOptions) {
            this.id = options.id;
            this.dataset = options.dataset;
            this.group = options.variable ?? 'wind';
            this.timestep = options.timestep ?? 0;
            this.spacing = options.spacing ?? 56;
            this.size = options.size ?? 28;
            this.speedRange = options.speedRange ?? [0, 20];
            this.colormap = options.colormap ?? DEFAULT_ARROW_COLORMAP;
            this.opacity = options.opacity ?? 0.9;
            this.minSpeed = options.minSpeed ?? 0.4;
        }

        onAdd(map: EngineMap, device: GpuDevice): void {
            this.map = map;
            this.device = device;
            const module = device.createShaderModule({
                code: /* wgsl */ `${FIELD_WGSL}
struct U { m: mat4x4<f32>, origin: vec4<f32>, bbox: vec4<f32>, su: vec4<f32>, sv: vec4<f32>, a: vec4<f32>, b: vec4<f32> }
@group(0) @binding(0) var<uniform> u: U;   // a: viewport px (xy), size px, min speed · b: speed range (xy), opacity
@group(0) @binding(1) var wind: texture_2d<i32>;
@group(0) @binding(2) var lut: texture_2d<f32>;
@group(0) @binding(3) var lut_s: sampler;
struct V { @builtin(position) pos: vec4<f32>, @location(0) t: f32 }
fn to_mercator(lonlat: vec2<f32>) -> vec2<f32> {
  let lat = clamp(lonlat.y, -85.051129, 85.051129);
  return vec2<f32>((lonlat.x + 180.0) / 360.0, (1.0 - log(tan(PI * 0.25 + radians(lat) * 0.5)) / PI) / 2.0);
}
fn clip_of(merc: vec2<f32>) -> vec4<f32> { return u.m * vec4<f32>(merc - u.origin.xy, 0.0, 1.0); }
@vertex fn vs(@location(0) pos: vec2<f32>, @location(1) uv: vec2<f32>) -> V {
  var o: V;
  o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
  o.t = 0.0;
  let w = field2(wind, uv, u.su, u.sv, false);
  let speed = length(w.xy);
  if (w.z < 0.5 || speed < u.a.w) { return o; }   // nodata or calm
  o.t = clamp((speed - u.b.x) / (u.b.y - u.b.x), 0.0, 1.0);
  let merc = to_mercator(vec2<f32>(mix(u.bbox.x, u.bbox.z, uv.x), mix(u.bbox.w, u.bbox.y, uv.y)));
  var clip = clip_of(merc);
  // The wind's direction on screen: a small step along it, projected.
  let clip2 = clip_of(merc + normalize(vec2<f32>(w.x, -w.y)) * 1e-5);
  let d = (clip2.xy / clip2.w - clip.xy / clip.w) * u.a.xy * 0.5;
  var dir = vec2<f32>(0.0, 1.0);
  if (length(d) > 0.0) { dir = normalize(d); }
  // The glyph's +y along the direction; a little larger with speed.
  let g = pos * u.a.z * (0.6 + 0.4 * o.t);
  let off = vec2<f32>(dir.y * g.x + dir.x * g.y, -dir.x * g.x + dir.y * g.y);
  clip = vec4<f32>(clip.xy + off / (u.a.xy * 0.5) * clip.w, clip.zw);
  o.pos = clip;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(lut, lut_s, vec2<f32>(i.t, 0.5), 0.0);
  let alpha = c.a * u.b.z;
  return vec4<f32>(c.rgb * alpha, alpha);
}`,
            });
            this.pipeline = device.createRenderPipeline({
                layout: 'auto',
                vertex: {
                    module,
                    entryPoint: 'vs',
                    buffers: [
                        { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] },
                        { arrayStride: 8, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] },
                    ],
                },
                fragment: { module, entryPoint: 'fs', targets: [{ format: COLOR_FORMAT, blend: PREMULTIPLIED }] },
                primitive: { topology: 'triangle-list' },
            });
            // An arrow pointing +y in a unit box: a shaft and a head (Vane's glyph).
            const [shaft, head, base] = [0.06, 0.22, 0.12];
            const glyph = new Float32Array([-shaft, -0.5, shaft, -0.5, shaft, base, -shaft, -0.5, shaft, base, -shaft, base, -head, base, head, base, 0, 0.5]);
            this.glyph = device.createBuffer({ size: glyph.byteLength, usage: BUFFER.VERTEX | BUFFER.COPY_DST });
            device.queue.writeBuffer(this.glyph, 0, glyph);
            this.ubuf = device.createBuffer({ size: 160, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
            this.lut = lutTexture(device, null, vane.buildLut(this.colormap, [0, 1]));
            this.wind = null;
            this.instances = null;
            this.instanceCount = 0;
            if (this.fields) this.upload(this.fields);
            else void this.load(this.timestep);
            map.on('moveend', this.onMove);
        }

        onRemove(): void {
            this.map?.off('moveend', this.onMove);
            for (const t of [this.wind, this.lut]) t?.destroy();
            for (const b of [this.ubuf, this.glyph, this.instances]) b?.destroy();
            this.wind = null;
            this.instances = null;
            this.device = null;
            this.map = null;
            this.fields = null;
        }

        setTimestep(timestep: number): void {
            this.timestep = timestep;
            void this.load(timestep);
        }
        setOpacity(opacity: number): void {
            this.opacity = opacity;
            this.map?.triggerRepaint();
        }

        private async load(timestep: number): Promise<void> {
            const generation = ++this.generation;
            // (Arrows show whole timesteps: Vane rounds, a fraction would need two fields per arrow.)
            const step = Math.min(Math.max(Math.round(timestep), 0), this.dataset.meta.timesteps.length - 1);
            let fields: [WeatherField, WeatherField];
            try {
                const { u, v } = this.dataset.vectorGroup(this.group);
                fields = await Promise.all([this.dataset.getField(u, step), this.dataset.getField(v, step)]);
            } catch (err) {
                console.error(`weather: ${this.id}: failed to load timestep ${step}:`, err);
                return;
            }
            if (generation !== this.generation || !this.device) return;
            this.upload(fields);
        }

        private upload(fields: [WeatherField, WeatherField]): void {
            this.fields = fields;
            this.wind = fieldTexture(this.device, this.wind, interleave(fields[0], fields[1]), fields[0].width, fields[0].height, 2);
            this.updateAnchors();
        }

        /** The arrows of the current view: the data's grid, every `stride`-th point. */
        private updateAnchors(): void {
            const map = this.map;
            const device = this.device;
            if (!map || !device || !this.fields) return;
            const { width, height } = this.fields[0];
            const bbox = this.dataset.meta.bbox;
            const [west, south, east, north] = bbox;
            const center = map.getCenter();
            const lat = Math.min(Math.max(center.lat, south), north);
            const a = map.project([center.lng, lat]);
            const b = map.project([center.lng + (east - west) / (width - 1), lat - (north - south) / (height - 1)]);
            const cellPx = Math.min(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) || 1;
            const bounds = map.getBounds();
            const anchors = arrowAnchors(
                [width, height],
                bbox,
                { west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() },
                cellPx,
                this.spacing,
            );
            this.instances?.destroy();
            this.instanceCount = anchors.length / 2;
            this.instances = device.createBuffer({ size: Math.max(8, anchors.byteLength), usage: BUFFER.VERTEX | BUFFER.COPY_DST });
            device.queue.writeBuffer(this.instances, 0, anchors);
            map.triggerRepaint();
        }

        render(pass: GpuPass, args: FrameArgs): void {
            const device = this.device;
            if (!device || !this.fields || !this.wind || !this.instances || this.instanceCount === 0) return;
            const [west, south, east, north] = this.dataset.meta.bbox;
            const ratio = args.size[0] / args.cssSize[0];
            const u = new Float32Array(40);
            u.set(args.relativeMatrix, 0);
            u.set([args.origin[0]!, args.origin[1]!, 0, 0], 16);
            u.set([west, south, east, north], 20);
            u.set(scaleOffset(this.fields[0]), 24);
            u.set(scaleOffset(this.fields[1]), 28);
            u.set([args.size[0], args.size[1], this.size * ratio, this.minSpeed], 32);
            u.set([this.speedRange[0], this.speedRange[1], this.opacity, 0], 36);
            device.queue.writeBuffer(this.ubuf, 0, u);
            pass.setPipeline(this.pipeline);
            pass.setBindGroup(0, device.createBindGroup({
                layout: (this.pipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.ubuf } },
                    { binding: 1, resource: this.wind.createView() },
                    { binding: 2, resource: this.lut.createView() },
                    { binding: 3, resource: this.sampler },
                ],
            }));
            pass.setVertexBuffer(0, this.glyph);
            pass.setVertexBuffer(1, this.instances);
            pass.draw(9, this.instanceCount);
        }
    }

    return { ColormapLayer, ParticlesLayer, ArrowsLayer };
}

/** The weather layer classes for one map. */
export type WeatherLayers = {
    renderer: 'rijwind-gl' | 'maplibre';
    /* eslint-disable @typescript-eslint/no-explicit-any */
    ColormapLayer: new (options: ColormapLayerOptions) => any;
    ParticlesLayer: new (options: ParticlesLayerOptions) => any;
    ArrowsLayer: new (options: ArrowsLayerOptions) => any;
    /** Isolines as style layers (Vane's, on either map): `new W.ContoursLayer(options).addTo(map)`. */
    ContoursLayer: new (options: any) => any;
    /** Numbers on the grid as a style layer (Vane's, on either map): `new W.ValuesLayer(options).addTo(map)`. */
    ValuesLayer: new (options: any) => any;
    /* eslint-enable @typescript-eslint/no-explicit-any */
};

let vanePromise: Promise<VaneModule> | null = null;
function loadVane(): Promise<VaneModule> {
    // An optional peer dependency: whoever imports this module has it installed (its types are not needed here).
    // @ts-ignore -- resolved by the app's bundler or import map
    vanePromise ??= (import('@rijwind/vane') as Promise<VaneModule>).catch((err: unknown) => {
        vanePromise = null;
        throw new Error(`@chieftools/mapchief/weather needs @rijwind/vane (npm install @rijwind/vane): ${String(err)}`);
    });
    return vanePromise;
}

/**
 * The weather layer classes for a map from `createMap()`: WebGPU layers on the engine (`renderer: "rijwind-gl"`),
 * Vane's own WebGL layers on MapLibre. Same options and methods either way. `vane`: the `@rijwind/vane` module, if
 * you have it imported already (else it is imported here).
 */
export async function weatherLayers(created: { renderer: 'rijwind-gl' | 'maplibre' }, vane?: unknown): Promise<WeatherLayers> {
    const v = (vane as VaneModule | undefined) ?? (await loadVane());
    type Ctor = new (options: unknown) => unknown;
    if (created.renderer === 'maplibre') {
        return {
            renderer: 'maplibre',
            ColormapLayer: v.ColormapLayer as Ctor,
            ParticlesLayer: v.ParticlesLayer as Ctor,
            ArrowsLayer: v.ArrowsLayer as Ctor,
            ContoursLayer: v.ContoursLayer as Ctor,
            ValuesLayer: v.ValuesLayer as Ctor,
        };
    }
    return { renderer: 'rijwind-gl', ...engineLayers(v), ContoursLayer: v.ContoursLayer as Ctor, ValuesLayer: engineValuesLayer(v) };
}

/**
 * Vane's values layer on the engine. The engine draws the map's place names above a weather layer, bright and
 * readable, so a number that ran through one would cost both: here a number gives way to a name. The layer goes
 * under the map's own labels in the stack (they are placed first) and no longer overlaps a label or icon that is
 * placed (the room kept around them does not count); it still moves no label itself. (On MapLibre the names sit dim under the field and the grid stays complete.)
 */
function engineValuesLayer(v: VaneModule): new (options: unknown) => unknown {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const Base = v.ValuesLayer as new (options: any) => { id: string; addTo(map: any): unknown };
    return class extends Base {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        addTo(map: any): unknown {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const self = this as any;
            if (self.beforeId === undefined) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                self.beforeId = (map.getStyle?.()?.layers ?? []).find((l: any) => l.type === 'symbol')?.id;
            }
            const out = super.addTo(map);
            map.setLayoutProperty(this.id, 'text-allow-overlap', false);
            // (Off a name itself, not out of the room the map keeps around it: the grid stays nearly complete.)
            map.setLayoutProperty(this.id, 'symbolIgnoresPadding', true);
            return out;
        }
    };
}
