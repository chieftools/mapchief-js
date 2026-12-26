import { describe, expect, test } from 'vitest';

import { DEFAULT_FOV, FOV_RANGE, LIGHT_PRESETS, engineFeatures, engineView, withFlat } from './gl-options.js';

describe('createMap: field of view, light preset and camera collision reach the engine', () => {
    test('nothing given, nothing passed', () => {
        expect(engineView({})).toEqual({});
    });

    test('fov in degrees, clamped to MapLibre\'s range', () => {
        expect(engineView({ fov: 12.29 })).toEqual({ fov: 12.29 });
        expect(engineView({ fov: 0 }).fov).toBe(FOV_RANGE[0]);
        expect(engineView({ fov: 400 }).fov).toBe(FOV_RANGE[1]);
        expect(DEFAULT_FOV).toBeCloseTo(36.86989764584402, 12);
        expect(() => engineView({ fov: Number.NaN })).toThrow(/fov/);
        expect(() => engineView({ fov: '30' as never })).toThrow(/fov/);
    });

    test('a light preset every hosted style has', () => {
        expect(LIGHT_PRESETS).toEqual(['dawn', 'day', 'dusk', 'night']);
        for (const p of LIGHT_PRESETS) expect(engineView({ lightPreset: p })).toEqual({ lightPreset: p });
        expect(() => engineView({ lightPreset: 'noon' })).toThrow(/dawn, day, dusk, night/);
    });

    test('a light that follows the sun or the visitor is not a preset yet', () => {
        expect(engineView({ lightPreset: 'auto' })).toEqual({});
        expect(engineView({ lightPreset: 'system' })).toEqual({});
    });

    test('camera collision is a switch', () => {
        expect(engineView({ cameraCollision: false })).toEqual({ cameraCollision: false });
        expect(engineView({ cameraCollision: true })).toEqual({ cameraCollision: true });
    });
});

describe('createMap: the switches of the 3D map', () => {
    test('nothing given: everything as the style has it', () => {
        expect(engineFeatures(withFlat({}))).toEqual({ options: {} });
    });

    test('each switch reaches the engine under its own name', () => {
        expect(engineFeatures({ trees: false, shadows: false, ambientOcclusion: false, streetDetail: false, contours: true })).toEqual({
            trees: false,
            shadows: false,
            ambientOcclusion: false,
            options: { streetDetail: false, contours: true },
        });
    });

    test("buildings: on, off or a look; the standard map's options are just on", () => {
        const of = (buildings: never) => engineFeatures({ buildings }).buildings;
        const looks = [true, false, 'plain', 'textured', { color: '#334155' }] as never[];
        expect(looks.map(of)).toEqual([true, false, 'plain', 'textured', true]);
        expect(() => of('glass' as never)).toThrow(/plain/);
        expect(() => of(null as never)).toThrow(/plain/);
    });

    test("terrain: 3D ground on or off, or higher; the standard map's `terrain` is relief shading", () => {
        const of = (terrain3D: never) => engineFeatures({ terrain3D }).terrain3D;
        const grounds = [true, false, {}, { exaggeration: 1.5 }] as never[];
        expect(grounds.map(of)).toEqual([{ exaggeration: 1 }, false, { exaggeration: 1 }, { exaggeration: 1.5 }]);
        for (const e of [0, 11, '2', Number.NaN]) expect(() => of({ exaggeration: e } as never)).toThrow(/exaggeration/);
        expect(engineFeatures({ terrain: false })).toEqual({ hillshade: false, options: {} });
    });

    test('flat switches everything off, except what is asked for beside it', () => {
        expect(engineFeatures(withFlat({ flat: true }))).toEqual({
            buildings: false,
            trees: false,
            terrain3D: false,
            shadows: false,
            ambientOcclusion: false,
            options: { streetDetail: false },
        });
        expect(withFlat({ flat: true }).maxPitch).toBe(0);
        expect(withFlat({ flat: true, buildings: 'textured', maxPitch: 60, trees: undefined })).toMatchObject({
            buildings: 'textured',
            maxPitch: 60,
            trees: false,
        });
        expect(withFlat({ flat: false, trees: true })).toEqual({ trees: true });
    });
});
