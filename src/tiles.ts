/**
 * Tile-session helper for the Map Chief vector basemap.
 *
 * Basemap tiles are served from a CDN behind a short-lived signed URL. Rather
 * than bake that expiring URL into your MapLibre style (which breaks the map
 * once the token expires), open a *tile session*: the SDK registers a pmtiles
 * archive under a stable key and refreshes the underlying signed URL in the
 * background, so a long-open map keeps working without a restyle or flicker.
 *
 * The session also drives usage billing: a visitor's session costs one unit
 * per 24 hours, however many maps, pages and tokens it needs, so you're not
 * billed per tile and not per token.
 *
 * This module is a separate entry point (`@chieftools/mapchief/tiles`) and uses
 * `pmtiles` types only — pass your own `pmtiles` module + `Protocol` instance
 * so the SDK never bundles or pins a map library. Import it only if you render
 * the basemap; REST-only consumers can ignore it.
 *
 * @example
 * ```ts
 * import maplibregl from "maplibre-gl";
 * import * as pmtiles from "pmtiles";
 * import { createTileSession } from "@chieftools/mapchief/tiles";
 *
 * const protocol = new pmtiles.Protocol();
 * maplibregl.addProtocol("pmtiles", protocol.tile);
 *
 * const session = await createTileSession({ apiKey: "rw_live_…", pmtiles, protocol });
 *
 * const styleText = await (await fetch("https://map.chief.app/styles/light.json")).text();
 * const style = JSON.parse(styleText.replaceAll("{{TILE_URL}}", session.archiveKey));
 * const map = new maplibregl.Map({ container: "map", style });
 * // map.remove(); session.destroy();   // on teardown
 * ```
 */

import type { Protocol, RangeResponse, Source } from 'pmtiles';

import { keepToken, withSession } from './session.js';
import { withParam } from './token.js';
import { clientName } from './version.js';

/** A live tile session: a stable pmtiles archive key whose token is kept
 *  fresh in the background. Reference the key in a MapLibre style via
 *  `pmtiles://${archiveKey}`; call `destroy()` when you tear the map down. */
export type TileSession = {
    archiveKey: string;
    destroy: () => void;
};

export type CreateTileSessionOptions = {
    /** Plaintext API key — `rw_live_…` or `rw_test_…`. */
    apiKey: string;
    /** Your `pmtiles` module, used for the `PMTiles` + `FetchSource`
     *  constructors. Injected so the SDK doesn't bundle or pin pmtiles. */
    pmtiles: typeof import('pmtiles');
    /** Your pmtiles `Protocol` instance — the one you've already wired into
     *  MapLibre via `maplibregl.addProtocol("pmtiles", protocol.tile)`. The
     *  session registers (and on `destroy()` unregisters) its archive on it. */
    protocol: Protocol;
    /** Override the issuer base URL. Defaults to `https://api.map.chief.app`. */
    baseUrl?: string;
    /** Custom fetch implementation. Defaults to the global `fetch`. */
    fetch?: typeof fetch;
    /** Aborts the in-flight token fetch if you tear down mid-request. */
    signal?: AbortSignal;
};

const DEFAULT_BASE_URL = 'https://api.map.chief.app';
type TokenPayload = {
    url: string;
    // The API returns camelCase `expiresAt`; accept snake_case too in
    // case your own token endpoint reshapes the answer.
    expiresAt?: number;
    expires_at?: number;
};

async function fetchToken(
    issuerUrl: string,
    apiKey: string,
    fetchImpl: typeof fetch,
    signal: AbortSignal | undefined,
): Promise<{ url: string; expiresAt: number | null }> {
    const res = await fetchImpl(issuerUrl, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal,
    });
    if (!res.ok) {
        throw new Error(`tiles-token returned ${res.status}`);
    }
    const payload = (await res.json()) as TokenPayload;
    const raw = payload.expiresAt ?? payload.expires_at;
    return { url: payload.url, expiresAt: typeof raw === 'number' ? raw : null };
}

/**
 * Open a tile session: fetch the first signed URL, register a pmtiles archive
 * that serves bytes from it, and keep the URL fresh in the background.
 */
export async function createTileSession(opts: CreateTileSessionOptions): Promise<TileSession> {
    const { apiKey, pmtiles, protocol, signal } = opts;
    if (!apiKey) {
        throw new Error('createTileSession: apiKey is required');
    }
    const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const fetchImpl = opts.fetch ?? fetch;
    // All maps in a tab share the visitor's session, so they are billed once.
    const issuerUrl = withSession(withParam(`${baseUrl}/tiles/v1/token`, 'client', clientName()));

    // The archive key is the map's own, so concurrent maps never collide on the
    // shared protocol. `[a-z0-9-]` only, so it's safe inside the
    // `pmtiles://<key>/{z}/{x}/{y}` request URL.
    const archiveKey = `mapchief-${crypto.randomUUID()}`;

    // Reuse pmtiles' FetchSource for its battle-tested Range / ETag / browser-
    // cache handling, but keep a *stable* getKey() so a token refresh (which
    // changes only the query string) neither invalidates the registered archive
    // nor the cached header / directories. Refresh = mutate `inner.url`.
    const inner = new pmtiles.FetchSource('');
    const token = keepToken(async () => {
        const next = await fetchToken(issuerUrl, apiKey, fetchImpl, signal);
        inner.url = next.url;
        return next.expiresAt;
    });

    // The first token must be in hand before MapLibre asks the source for bytes.
    try {
        await token.ready();
    } catch (err) {
        token.stop();
        throw err;
    }

    const source: Source = {
        getKey: () => archiveKey,
        getBytes: async (offset: number, length: number, sig?: AbortSignal, etag?: string): Promise<RangeResponse> => {
            await token.ready();
            return inner.getBytes(offset, length, sig, etag);
        },
    };
    protocol.add(new pmtiles.PMTiles(source));

    return {
        archiveKey,
        destroy: () => {
            token.stop();
            protocol.tiles.delete(archiveKey);
        },
    };
}
