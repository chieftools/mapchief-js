import { describe, expect, test } from 'vitest';
import type { StyleSpecification } from 'maplibre-gl';

import {
    buildingsCoverage,
    intersectsBuildingsCoverage,
    registerBuildingsCoverage,
} from './buildings-coverage.js';
import { injectImagery, type ImageryEntry } from './style.js';

/** A trimmed hosted satellite style: the built-in imagery + a vector overlay. */
function hostedSatellite(): StyleSpecification {
    return {
        version: 8,
        sources: {},
        layers: [
            { id: 'satellite-background', type: 'background' },
            { id: 'satellite', type: 'raster', source: 'rijwind-satellite' },
            { id: 'satellite-nl', type: 'raster', source: 'rijwind-satellite-nl' },
            { id: 'satellite-bes', type: 'raster', source: 'rijwind-satellite-bes' },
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

describe('buildings coverage', () => {
    test('falls back to the built-in NL box without a token coverage', () => {
        expect(buildingsCoverage().NL).toEqual([3.2, 50.7, 7.3, 53.6]);
        expect(intersectsBuildingsCoverage([4.8, 52.3, 4.9, 52.4])).toBe(true);
        expect(intersectsBuildingsCoverage([13.3, 52.4, 13.5, 52.6])).toBe(false);
    });

    test('learns new countries from the token response', () => {
        registerBuildingsCoverage({ de: [5.87, 47.27, 15.04, 55.06], XX: [1, 2], YY: 'nope' });

        expect(buildingsCoverage().DE).toEqual([5.87, 47.27, 15.04, 55.06]);
        expect(buildingsCoverage().XX).toBeUndefined();
        expect(intersectsBuildingsCoverage([13.3, 52.4, 13.5, 52.6])).toBe(true);
        // The token's country list still gates it.
        expect(intersectsBuildingsCoverage([13.3, 52.4, 13.5, 52.6], ['NL'])).toBe(false);
    });

    test('a country with only a compact archive is not a tileset country', () => {
        // The token lists such a country in `buildings.archives`, never in `countries` / `coverage`: the standard
        // map (which draws tilesets) must not go looking for its tileset.json.
        const buildings = {
            baseUrl: 'https://cdn.example.com/buildings',
            query: 'token=q',
            countries: ['NL'],
            coverage: { NL: [3.2, 50.7, 7.3, 53.6] },
            archives: [
                {
                    id: 'buildings-at',
                    country: 'AT',
                    url: 'https://cdn.example.com/buildings/archive/AT/buildings-at-0123456789ab.pmtiles',
                    bounds: [9.53, 46.37, 17.16, 49.02],
                },
            ],
        };
        registerBuildingsCoverage(buildings.coverage);

        expect(buildingsCoverage().AT).toBeUndefined();
        // Vienna: no tileset coverage, so the 3D-tiles renderer is never loaded there.
        expect(intersectsBuildingsCoverage([16.3, 48.1, 16.5, 48.3], buildings.countries)).toBe(false);
        expect(intersectsBuildingsCoverage([4.8, 52.3, 4.9, 52.4], buildings.countries)).toBe(true);
    });

    test('ignores a missing coverage field', () => {
        registerBuildingsCoverage(undefined);
        registerBuildingsCoverage(null);
        expect(buildingsCoverage().NL).toBeDefined();
    });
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
        expect(style.sources['rijwind-satellite-be']).toEqual({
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
