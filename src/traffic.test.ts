import { describe, expect, test } from 'vitest';

import { engineBlocker, engineLanguage, engineStyleName, engineTraffic } from './gl-options.js';
import { MapStyle } from './style.js';

describe('createMap: the traffic layer runs on the engine', () => {
    test('traffic no longer asks for MapLibre', () => {
        expect(engineBlocker({ container: 'map', traffic: true })).toBeNull();
        expect(engineBlocker({ container: 'map', style: MapStyle.DARK, traffic: { incidents: false } })).toBeNull();
        expect(engineBlocker({ container: 'map', style: MapStyle.SATELLITE, traffic: { countries: ['NL'] } })).toBeNull();
    });

    test('what still needs MapLibre is unchanged', () => {
        expect(engineBlocker({ container: 'map', style: 'https://example.com/style.json', traffic: true })).toBe('custom style');
        expect(engineBlocker({ container: 'map', traffic: true, hash: true } as never)).toBe('hash');
        expect(engineBlocker({ container: 'map', traffic: true, projection: 'globe' } as never)).toBe('projection');
        expect(engineBlocker({ container: 'map', projection: 'mercator' } as never)).toBeNull();
    });

    test('the option reaches the engine as given', () => {
        expect(engineTraffic(undefined)).toEqual({});
        expect(engineTraffic(false)).toEqual({});
        expect(engineTraffic(true)).toEqual({ traffic: true });
        const options = { flow: true, incidents: false, countries: ['NL'], pollIntervalMs: 30000 };
        expect(engineTraffic(options)).toEqual({ traffic: options });
        // A copy: later changes to the caller's object don't reach a running layer.
        expect(engineTraffic(options).traffic).not.toBe(options);
    });
});

describe('setStyle takes a hosted MapStyle on the engine map too', () => {
    test('a MapStyle URL becomes the engine name; a name stays', () => {
        expect(engineStyleName(MapStyle.DARK)).toBe('dark');
        expect(engineStyleName(MapStyle.STREETS)).toBe('streets');
        expect(engineStyleName(MapStyle.LIGHT)).toBe('streets');
        expect(engineStyleName(MapStyle.HYBRID)).toBe('hybrid');
        expect(engineStyleName('outdoor')).toBe('outdoor');
    });
});

describe('the label language on the engine map', () => {
    test("'local' and nothing mean local names; a code stays", () => {
        expect(engineLanguage('local')).toBeNull();
        expect(engineLanguage(null)).toBeNull();
        expect(engineLanguage(undefined)).toBeNull();
        expect(engineLanguage('nl')).toBe('nl');
    });
});
