import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';

import { createClient } from './client.js';
import { ENGINE_VERSION } from './gl.js';
import { createTileSession } from './tiles.js';
import { SDK_VERSION, clientName } from './version.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('ENGINE_VERSION is the engine version package.json pins', () => {
    expect(pkg.dependencies['@chieftools/mapchief-engine']).toBe(ENGINE_VERSION);
});

test('SDK_VERSION is the version of package.json', () => {
    expect(SDK_VERSION).toBe(pkg.version);
});

test('a map names what draws it', () => {
    expect(clientName()).toBe(`mapchief-js/${pkg.version}`);
    expect(clientName('maplibre', '5.24.2')).toBe(`mapchief-js/${pkg.version},maplibre/5.24.2`);
    expect(clientName('engine', 'dev')).toBe(`mapchief-js/${pkg.version},engine`);
    expect(clientName('engine')).toBe(`mapchief-js/${pkg.version},engine`);
});

test('every API call of the client says the SDK version', async () => {
    const asked: Request[] = [];
    const api = createClient({
        apiKey: 'rw_test_k',
        fetch: async (input) => {
            asked.push(input as Request);
            return Response.json({});
        },
    });
    await api.raw.GET('/search/geocode/v1/forward', { params: { query: { q: 'Den Haag & co' } } });
    await api.raw.GET('/tiles/v1/token');
    await api.elevation({ points: [{ lat: 52.4, lon: 4.9 }] });

    const urls = asked.map((r) => new URL(r.url));
    expect(urls.map((u) => u.searchParams.get('client'))).toEqual(Array(3).fill(clientName()));
    expect(urls[0]!.searchParams.get('q')).toBe('Den Haag & co');
    // No header of our own: a browser would have to ask the API for permission first.
    const headers: string[] = [];
    asked[0]!.headers.forEach((_, name) => headers.push(name));
    expect(headers).toEqual(['authorization']);
    expect(await asked[2]!.json()).toEqual({ points: [{ lat: 52.4, lon: 4.9 }] });
});

test('a tile session for your own MapLibre says the SDK version, not which map', async () => {
    const fetchToken = vi.fn(async (_url: string) => Response.json({ url: 'https://cdn.example.com/x.pmtiles' }));
    class Any {}
    const session = await createTileSession({
        apiKey: 'rw_test_k',
        pmtiles: { FetchSource: Any, PMTiles: Any } as never,
        protocol: { add: () => {}, tiles: new Map() } as never,
        fetch: fetchToken as never,
    });
    session.destroy();
    expect(new URL(fetchToken.mock.calls[0]![0]).searchParams.get('client')).toBe(clientName());
});
