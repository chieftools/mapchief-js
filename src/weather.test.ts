import { describe, expect, test } from 'vitest';

import { arrowAnchors, bracket, interleave, mercator, particleKeep, seededRandom, stopsRange, weatherLayers } from './weather.js';

describe('weather: the pieces the layers are built from', () => {
    test('mercator: the world is the unit square, latitude clamped to the mercator limit', () => {
        expect(mercator(-180, 0)).toEqual([0, 0.5]);
        expect(mercator(180, 0)[0]).toBe(1);
        expect(mercator(0, 90)[1]).toBeCloseTo(0, 6);
        expect(mercator(0, -90)[1]).toBeCloseTo(1, 6);
        const [x, y] = mercator(4.9, 52.37); // Amsterdam
        expect(x).toBeCloseTo(0.513611, 5);
        expect(y).toBeCloseTo(0.328639, 5);
    });

    test('bracket: the two steps around a fractional timestep', () => {
        expect(bracket(3.5, 49)).toEqual({ t0: 3, t1: 4, frac: 0.5 });
        expect(bracket(3, 49)).toEqual({ t0: 3, t1: 4, frac: 0 });
        expect(bracket(48, 49)).toEqual({ t0: 48, t1: 48, frac: 0 }); // the last step has no next one
        expect(bracket(99, 49)).toEqual({ t0: 48, t1: 48, frac: 0 });
        expect(bracket(-2, 49)).toEqual({ t0: 0, t1: 1, frac: 0 });
        expect(bracket(0, 1)).toEqual({ t0: 0, t1: 0, frac: 0 });
    });

    test('stopsRange: explicit stops give their own value range', () => {
        expect(stopsRange([[-30, '#00f'], [0, '#fff'], [45, '#f00']])).toEqual([-30, 45]);
    });

    test('seededRandom: the same seed gives the same numbers, in [0, 1)', () => {
        const a = seededRandom(7);
        const b = seededRandom(7);
        const c = seededRandom(8);
        const run = Array.from({ length: 1000 }, () => a());
        expect(run).toEqual(Array.from({ length: 1000 }, () => b()));
        expect(run.slice(0, 5)).not.toEqual(Array.from({ length: 5 }, () => c()));
        expect(Math.min(...run)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...run)).toBeLessThan(1);
        const mean = run.reduce((s, v) => s + v, 0) / run.length;
        expect(mean).toBeGreaterThan(0.45);
        expect(mean).toBeLessThan(0.55);
    });

    test('particleKeep: all particles on a fine grid, a fifth once one cell fills the view', () => {
        expect(particleKeep(10, 10, 300)).toBe(1); // 300 cells across
        expect(particleKeep(0.3, 360, 1440)).toBeCloseTo(0.2, 5); // 1.2 cells across
        const mid = particleKeep(1, 360, 1440); // 4 cells across
        expect(mid).toBeGreaterThan(0.2);
        expect(mid).toBeLessThan(1);
        expect(particleKeep(1, 1, 1)).toBe(1);
    });

    test('arrowAnchors: the grid thinned so arrows stay `spacing` px apart, only around the view', () => {
        const bbox: [number, number, number, number] = [0, 50, 10, 55];
        const view = { west: 2, south: 51, east: 6, north: 53 };
        // 101 × 51 grid: 0.1° per cell; 20 px per cell → every 3rd point at 56 px spacing.
        const anchors = arrowAnchors([101, 51], bbox, view, 20, 56);
        expect(anchors.length % 2).toBe(0);
        const us = new Set<number>();
        for (let i = 0; i < anchors.length; i += 2) {
            const j = Math.round(anchors[i]! * 100);
            const k = Math.round(anchors[i + 1]! * 50);
            expect(j % 3).toBe(0);
            expect(k % 3).toBe(0);
            us.add(j);
            // inside the view, plus one stride of margin
            expect(j).toBeGreaterThanOrEqual(20 - 3);
            expect(j).toBeLessThanOrEqual(60 + 3);
        }
        expect(us.size).toBeGreaterThan(10);
        // Cells larger than the spacing: every grid point.
        const all = arrowAnchors([11, 6], bbox, { west: 0, south: 50, east: 10, north: 55 }, 80, 56);
        expect(all.length).toBe(11 * 6 * 2);
        // A view off the data: nothing.
        expect(arrowAnchors([101, 51], bbox, { west: 40, south: 10, east: 50, north: 20 }, 20, 56).length).toBe(0);
    });

    test('interleave: u and v per grid point', () => {
        const f = (data: number[]) => ({ data: Int16Array.from(data), width: 2, height: 2, scale: 0.01, offset: 0, nodata: -32768 });
        expect(Array.from(interleave(f([1, 2, 3, 4]), f([5, 6, 7, 8])))).toEqual([1, 5, 2, 6, 3, 7, 4, 8]);
    });
});

describe('weatherLayers: the right classes for the renderer', () => {
    class Tag {
        constructor(readonly options: unknown) {}
    }
    const vane = {
        buildLut: () => new Uint8Array(1024),
        ColormapLayer: class extends Tag {},
        ParticlesLayer: class extends Tag {},
        ArrowsLayer: class extends Tag {},
        ContoursLayer: class extends Tag {},
        ValuesLayer: class extends Tag {},
    };

    test('on MapLibre: Vane\'s own layers', async () => {
        const W = await weatherLayers({ renderer: 'maplibre' }, vane);
        expect(W.renderer).toBe('maplibre');
        expect(W.ColormapLayer).toBe(vane.ColormapLayer);
        expect(W.ParticlesLayer).toBe(vane.ParticlesLayer);
        expect(W.ArrowsLayer).toBe(vane.ArrowsLayer);
        expect(W.ContoursLayer).toBe(vane.ContoursLayer);
        expect(W.ValuesLayer).toBe(vane.ValuesLayer);
    });

    test('on the engine a value number gives way to a place name', async () => {
        const calls: unknown[][] = [];
        class FakeValues {
            id: string;
            beforeId?: string;
            constructor(o: { id: string; beforeId?: string }) {
                this.id = o.id;
                this.beforeId = o.beforeId;
            }
            addTo(map: { addLayer(l: unknown, before?: string): void }) {
                map.addLayer({ id: this.id, type: 'symbol' }, this.beforeId);
                return this;
            }
        }
        const map = {
            getStyle: () => ({ layers: [{ id: 'water', type: 'fill' }, { id: 'places', type: 'symbol' }, { id: 'pois', type: 'symbol' }] }),
            addLayer: (l: unknown, before?: string) => calls.push(['addLayer', l, before]),
            setLayoutProperty: (...a: unknown[]) => calls.push(['setLayoutProperty', ...a]),
        };
        const W = await weatherLayers({ renderer: 'rijwind-gl' }, { ...vane, ValuesLayer: FakeValues });
        const layer = new W.ValuesLayer({ id: 'wx-values' }).addTo(map);
        expect(layer).toBeInstanceOf(FakeValues);
        // Under the map's own labels (they are placed first), and no longer drawn through what is placed.
        expect(calls).toEqual([
            ['addLayer', { id: 'wx-values', type: 'symbol' }, 'places'],
            ['setLayoutProperty', 'wx-values', 'text-allow-overlap', false],
            ['setLayoutProperty', 'wx-values', 'symbolIgnoresPadding', true],
        ]);
        // A caller's own `beforeId` stands.
        calls.length = 0;
        new W.ValuesLayer({ id: 'v2', beforeId: 'pois' }).addTo(map);
        expect(calls[0]).toEqual(['addLayer', { id: 'v2', type: 'symbol' }, 'pois']);
        // On MapLibre the class is Vane's, untouched.
        expect((await weatherLayers({ renderer: 'maplibre' }, { ...vane, ValuesLayer: FakeValues })).ValuesLayer).toBe(FakeValues);
    });

    test('on the engine: WebGPU custom layers with Vane\'s options, and Vane\'s style layers', async () => {
        const W = await weatherLayers({ renderer: 'rijwind-gl' }, vane);
        expect(W.renderer).toBe('rijwind-gl');
        expect(W.ColormapLayer).not.toBe(vane.ColormapLayer);
        expect(W.ContoursLayer).toBe(vane.ContoursLayer);
        // Vane's values layer, with one change on the engine (next test).
        expect(Object.getPrototypeOf(W.ValuesLayer)).toBe(vane.ValuesLayer);
        const dataset = {
            meta: { bbox: [0, 49, 10, 56] as [number, number, number, number], timesteps: ['a', 'b'] },
            variableMeta: () => ({ default_colormap: 'viridis', default_clim: [0, 30] as [number, number] }),
            vectorGroup: () => ({ u: 'wind_u', v: 'wind_v' }),
            getField: () => Promise.reject(new Error('not in this test')),
        };
        for (const layer of [
            new W.ColormapLayer({ id: 'c', dataset, variable: 'temperature' }),
            new W.ParticlesLayer({ id: 'p', dataset, seed: 1 }),
            new W.ArrowsLayer({ id: 'a', dataset }),
        ]) {
            expect(layer.type).toBe('custom');
            expect(typeof layer.render).toBe('function');
            expect(typeof layer.onAdd).toBe('function');
            expect(typeof layer.onRemove).toBe('function');
            expect(typeof layer.setTimestep).toBe('function');
            expect(typeof layer.setOpacity).toBe('function');
        }
        expect(typeof new W.ColormapLayer({ id: 'c2', dataset, variable: 'temperature' }).setColormap).toBe('function');
        expect(typeof new W.ParticlesLayer({ id: 'p2', dataset }).prerender).toBe('function');
    });
});
