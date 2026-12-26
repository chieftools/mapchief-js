import { describe, expect, test } from 'vitest';

import { engineBlocker, engineLanguage, engineStyleName } from './gl-options.js';
import { MapStyle } from './style.js';

describe('which options need MapLibre', () => {
    test('a hosted style runs on the engine', () => {
        expect(engineBlocker({ container: 'map' })).toBeNull();
        expect(engineBlocker({ container: 'map', style: MapStyle.SATELLITE })).toBeNull();
        expect(engineBlocker({ container: 'map', projection: 'mercator' } as never)).toBeNull();
        expect(engineBlocker({ container: 'map', minPitch: 10, maxPitch: 60 })).toBeNull();
    });

    test('a custom style, hash or another projection does not', () => {
        expect(engineBlocker({ container: 'map', style: 'https://example.com/style.json' })).toBe('custom style');
        expect(engineBlocker({ container: 'map', hash: true } as never)).toBe('hash');
        expect(engineBlocker({ container: 'map', projection: 'globe' } as never)).toBe('projection');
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
