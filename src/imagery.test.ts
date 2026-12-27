import { describe, expect, test } from 'vitest';
import type { StyleSpecification } from 'maplibre-gl';

import { injectImagery, type ImageryEntry } from './style.js';

/** A trimmed hosted satellite style: the built-in imagery + a vector overlay. */
function hostedSatellite(): StyleSpecification {
    return {
        version: 8,
        sources: {},
        layers: [
            { id: 'satellite-background', type: 'background' },
            { id: 'satellite', type: 'raster', source: 'mapchief-satellite' },
            { id: 'satellite-nl', type: 'raster', source: 'mapchief-satellite-nl' },
            { id: 'satellite-bes', type: 'raster', source: 'mapchief-satellite-bes' },
            { id: 'roads', type: 'line', source: 'protomaps', 'source-layer': 'roads' },
        ],
    } as StyleSpecification;
}

const aerial = (id: string, country: string): ImageryEntry => ({
    id,
    country,
    role: 'aerial',
    minzoom: 13,
    maxzoom: 19,
    bounds: [2.5, 49.5, 6.4, 51.5],
    attribution: 'Orthophoto © Example',
});

describe('injectImagery', () => {
    test('leaves the hosted style untouched without imagery[]', () => {
        const style = hostedSatellite();
        const before = JSON.stringify(style);

        injectImagery(style, [], () => 'unused');

        expect(JSON.stringify(style)).toBe(before);
    });

    test('skips the archives the hosted style already carries', () => {
        const style = hostedSatellite();
        injectImagery(style, [aerial('satellite-nl', 'NL'), aerial('satellite-nl-bes', 'NL')], () => 'k');

        expect(style.layers.map((l) => l.id)).toEqual([
            'satellite-background',
            'satellite',
            'satellite-nl',
            'satellite-bes',
            'roads',
        ]);
    });

    test('adds a new country above the imagery, below the overlay, with its credit and fade', () => {
        const style = hostedSatellite();
        const keys: string[] = [];

        injectImagery(style, [aerial('satellite-be', 'BE')], (id) => {
            keys.push(id);
            return `key-${id}`;
        });

        expect(keys).toEqual(['satellite-be']);
        expect(style.layers.map((l) => l.id)).toEqual([
            'satellite-background',
            'satellite',
            'satellite-nl',
            'satellite-bes',
            'satellite-be',
            'roads',
        ]);
        expect(style.sources['mapchief-satellite-be']).toEqual({
            type: 'raster',
            url: 'pmtiles://key-satellite-be',
            tileSize: 256,
            attribution: 'Orthophoto © Example',
        });
        const layer = style.layers.find((l) => l.id === 'satellite-be') as { minzoom?: number; paint?: unknown };
        expect(layer.minzoom).toBe(13);
        expect(layer.paint).toEqual({ 'raster-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 13.5, 1] });
    });

    test('never touches a vector-only style', () => {
        const style = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background' }] } as StyleSpecification;
        injectImagery(style, [aerial('satellite-be', 'BE')], () => 'k');
        expect(style.layers).toHaveLength(1);
    });
});
