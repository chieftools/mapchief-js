import { describe, expect, test } from 'vitest';

import { engineTokenUrls, parseBuildingsAccess, parseTrafficGrant, terrainTileTemplate, tokenRequest, withParam } from './token.js';
import { MapStyle, isHostedStyle, styleDefaults } from './style.js';

const BASE = 'https://api.rijwind.com/';

describe('where a map gets its tile token', () => {
    test('by default: /tiles/v1/token with the API key as a Bearer', () => {
        expect(tokenRequest({ apiKey: 'rw_test_k' }, BASE)).toEqual({
            url: 'https://api.rijwind.com/tiles/v1/token',
            headers: { Authorization: 'Bearer rw_test_k', Accept: 'application/json' },
        });
    });

    test('tokenUrl: the caller’s endpoint, no key and no Authorization header', () => {
        const r = tokenRequest({ tokenUrl: 'https://app.example.com/api/tiles-token?sig=abc' }, BASE);
        expect(r.url).toBe('https://app.example.com/api/tiles-token?sig=abc');
        expect(r.headers).toEqual({ Accept: 'application/json' });
        // A key next to it is not sent to someone else's endpoint.
        expect(tokenRequest({ apiKey: 'rw_live_x', tokenUrl: '/t' }, BASE).headers.Authorization).toBeUndefined();
    });

    test('neither a key nor a token URL is an error', () => {
        expect(() => tokenRequest({}, BASE)).toThrow(/apiKey/);
    });

    test('the 3D map gets the key in the query, or the token URLs as given', () => {
        expect(engineTokenUrls({ apiKey: 'rw_test_a b' }, BASE)).toEqual({
            tokenUrl: 'https://api.rijwind.com/tiles/v1/token?key=rw_test_a%20b',
        });
        expect(engineTokenUrls({ tokenUrl: '/api/v1/demo/tiles-token', trafficTokenUrl: '/api/v1/demo/traffic-token' }, BASE)).toEqual({
            tokenUrl: '/api/v1/demo/tiles-token',
            trafficTokenUrl: '/api/v1/demo/traffic-token',
        });
        expect(engineTokenUrls({ tokenUrl: '/t' }, BASE)).toEqual({ tokenUrl: '/t' });
    });

    test('query parameters are appended to a URL with or without a query', () => {
        expect(withParam('/t', 'session', 'a')).toBe('/t?session=a');
        expect(withParam('/t?signature=x', 'session', 'a/b')).toBe('/t?signature=x&session=a%2Fb');
    });

    test('terrain tiles: the key’s endpoint, the caller’s template, or none', () => {
        expect(terrainTileTemplate({ apiKey: 'k' }, BASE)).toBe('https://api.rijwind.com/tiles/v1/terrain/{z}/{x}/{y}?key=k');
        expect(terrainTileTemplate({ tokenUrl: '/t' }, BASE)).toBeNull();
        expect(terrainTileTemplate({ tokenUrl: '/t', terrainTileUrl: '/dem/{z}/{x}/{y}' }, BASE)).toBe('/dem/{z}/{x}/{y}');
        // With a key and an own token URL the key is still not put in a URL the caller didn't ask for.
        expect(terrainTileTemplate({ apiKey: 'k', tokenUrl: '/t' }, BASE)).toBeNull();
    });
});

describe('the traffic grant', () => {
    const grant = { baseUrl: 'https://cdn.rijwind.com/traffic', query: 'token=t&expires=9', expiresAt: 9, countries: ['NL'] };

    test('from a token response (camelCase)', () => {
        expect(parseTrafficGrant({ url: 'u', traffic: grant })).toEqual(grant);
    });

    test('bare and snake_case (the demo traffic-token endpoint)', () => {
        expect(
            parseTrafficGrant({ base_url: 'https://cdn.rijwind.com/traffic/', query: 'token=t&expires=9', expires_at: 9, countries: ['nl'] }),
        ).toEqual(grant);
    });

    test('none in a plain token response', () => {
        expect(parseTrafficGrant({ url: 'u', expires_at: 1, buildings: { base_url: 'b', query: 'q' } })).toBeNull();
        expect(parseTrafficGrant(null)).toBeNull();
    });
});

describe('a hosted style’s defaults (constructor and setStyle)', () => {
    test('hosted styles are recognised, other URLs not', () => {
        expect(isHostedStyle(MapStyle.DARK)).toBe(true);
        expect(isHostedStyle('https://example.com/style.json')).toBe(false);
        expect(isHostedStyle(undefined)).toBe(false);
    });

    test('Outdoor brings hillshade and contours, no buildings', () => {
        expect(styleDefaults(MapStyle.OUTDOOR, {})).toEqual({ terrain: true, contours: true, buildings: false });
    });

    test('the Streets family has buildings in its own colour; satellite none', () => {
        expect(styleDefaults(MapStyle.DARK, {})).toEqual({ terrain: false, contours: false, buildings: { color: '#3a3f47' } });
        expect(styleDefaults(MapStyle.STREETS, {}).buildings).toEqual({ color: '#dad5cd' });
        expect(styleDefaults(MapStyle.HYBRID, {}).buildings).toBe(false);
    });

    test('what the options said wins', () => {
        expect(styleDefaults(MapStyle.OUTDOOR, { terrain: false, contours: false, buildings: true })).toEqual({
            terrain: false,
            contours: false,
            buildings: { color: '#dad5cd' },
        });
        expect(styleDefaults(MapStyle.DARK, { buildings: false }).buildings).toBe(false);
        expect(styleDefaults(MapStyle.GRAYSCALE, { buildings: { color: '#111' } }).buildings).toEqual({ color: '#111' });
    });
});

describe('parseBuildingsAccess', () => {
    const access = { baseUrl: 'https://cdn.example.com/buildings', query: 'token=t', expiresAt: 9, countries: ['NL'] };

    test('reads both spellings', () => {
        expect(parseBuildingsAccess(access)).toEqual(access);
        expect(
            parseBuildingsAccess({ base_url: access.baseUrl, query: access.query, expires_at: 9, countries: ['NL'] }),
        ).toEqual(access);
    });

    test('is null without a base URL', () => {
        expect(parseBuildingsAccess(undefined)).toBeNull();
        expect(parseBuildingsAccess({ query: 'token=t', countries: [] })).toBeNull();
    });
});
