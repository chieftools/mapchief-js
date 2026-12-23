import { describe, expect, test } from 'vitest';

import { DEFAULT_FOV, FOV_RANGE, LIGHT_PRESETS, engineOptions, engineView } from './gl-options.js';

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

    test('camera collision is a switch', () => {
        expect(engineView({ cameraCollision: false })).toEqual({ cameraCollision: false });
        expect(engineView({ cameraCollision: true })).toEqual({ cameraCollision: true });
    });
});

describe('createMap: what is on unless switched off', () => {
    test('buildings and street detail are on by default', () => {
        expect(engineOptions({})).toEqual({});
        expect(engineOptions({ buildings: true, streetDetail: true })).toEqual({});
    });

    test('either can be switched off', () => {
        expect(engineOptions({ streetDetail: false })).toEqual({ streetDetail: false });
        expect(engineOptions({ buildings: false })).toEqual({ objects3d: false });
        expect(engineOptions({ buildings: false, streetDetail: false })).toEqual({ objects3d: false, streetDetail: false });
    });
});
