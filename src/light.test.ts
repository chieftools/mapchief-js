import { afterEach, describe, expect, test, vi } from 'vitest';

import { lightFor, sunLightPreset, sunPosition, watchLight } from './light.js';

const AMSTERDAM: [number, number] = [4.9, 52.37];
const at = (iso: string) => new Date(iso);

describe('the sun', () => {
    test('stands where the almanac has it', () => {
        // Noon at the solstices: 90° - latitude ± the earth's tilt.
        expect(sunPosition(AMSTERDAM, at('2026-06-21T11:42:00Z')).altitude).toBeCloseTo(61.07, 0);
        expect(sunPosition(AMSTERDAM, at('2026-12-21T11:39:00Z')).altitude).toBeCloseTo(14.19, 0);
        // Sunrise and sunset in Amsterdam on the equinox (06:43 and 18:52 local time; the disc's edge, so -0.8°).
        expect(sunPosition(AMSTERDAM, at('2026-03-20T05:43:00Z')).altitude).toBeCloseTo(-0.8, 0);
        expect(sunPosition(AMSTERDAM, at('2026-03-20T17:52:00Z')).altitude).toBeCloseTo(-0.8, 0);
    });

    test('gives each part of the day its light', () => {
        const light = (time: string) => sunLightPreset(AMSTERDAM, at(`2026-03-20T${time}:00Z`));
        expect(['02:00', '05:45', '11:30', '17:50', '21:00'].map(light)).toEqual(['night', 'dawn', 'day', 'dusk', 'night']);
    });

    test('is the one at the place, not at the visitor', () => {
        const now = at('2026-03-20T11:30:00Z');
        expect(sunLightPreset({ lng: 174.76, lat: -36.85 }, now)).toBe('night'); // Auckland
        expect(sunLightPreset([-122.4, 37.8], now)).toBe('night'); // San Francisco
        expect(sunLightPreset([4.9 + 360, 52.37], now)).toBe('day'); // the same place, once around the world
    });

    test('does not set in a polar summer, nor rise in a polar winter', () => {
        const hours = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
        const lights = (day: string) => new Set(hours.map((h) => sunLightPreset([15.6, 78.2], at(`${day}T${h}:00:00Z`))));
        expect(lights('2026-06-21')).toEqual(new Set(['day']));
        expect(lights('2026-12-21')).toEqual(new Set(['night']));
    });
});

describe('the light that follows', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    const page = (dark: boolean) => {
        const query = Object.assign(new EventTarget(), { matches: dark });
        const doc = Object.assign(new EventTarget(), { hidden: false });
        vi.stubGlobal('matchMedia', () => query);
        vi.stubGlobal('document', doc);
        return { query, doc };
    };

    test("the visitor's dark mode is night, light mode is day; Dark and Black stay night", () => {
        page(true);
        expect(lightFor('system', 'streets', AMSTERDAM)).toBe('night');
        page(false);
        expect(lightFor('system', 'streets', AMSTERDAM)).toBe('day');
        expect(lightFor('system', 'dark', AMSTERDAM)).toBe('night');

        vi.useFakeTimers({ now: at('2026-03-20T11:30:00Z') });
        expect(lightFor('auto', 'streets', AMSTERDAM)).toBe('day');
        expect(lightFor('auto', 'black', AMSTERDAM)).toBe('night');
    });

    test('looks again when something changed, and not after it is stopped', () => {
        vi.useFakeTimers();
        const { query, doc } = page(false);
        const moves = new Set<() => void>();
        const map = { on: (_: string, fn: () => void) => moves.add(fn), off: (_: string, fn: () => void) => moves.delete(fn) };
        const update = vi.fn();
        const stop = watchLight(map, update);

        moves.forEach((fn) => fn());
        query.dispatchEvent(new Event('change'));
        vi.advanceTimersByTime(60_000);
        expect(update).toHaveBeenCalledTimes(3);

        doc.hidden = true;
        vi.advanceTimersByTime(600_000);
        expect(update).toHaveBeenCalledTimes(3);
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        expect(update).toHaveBeenCalledTimes(4);

        stop();
        query.dispatchEvent(new Event('change'));
        doc.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(60_000);
        expect([moves.size, update.mock.calls.length]).toEqual([0, 4]);
    });
});
