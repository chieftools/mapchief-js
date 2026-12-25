/**
 * Headless REST client for the Map Chief API — geocoding, routing, matrix,
 * isochrone, and the low-level tile-token signer. No map renderer, safe to
 * use in Node or any backend.
 *
 * This is the light entry point: `import { createClient } from "@chieftools/mapchief/client"`.
 * It pulls in no map library. The main `@chieftools/mapchief` entry re-exports
 * everything here too, plus the browser `Map`.
 *
 * Types in `./types.ts` are generated from the public API reference
 * (`https://api.rijwind.com/openapi.json`). Regenerate with `npm run gen-types`.
 */

import createOpenApiClient, { createQuerySerializer } from 'openapi-fetch';

import { config } from './config.js';
import type { paths } from './types.js';
import { clientName } from './version.js';

export type MapChiefClientOptions = {
    /** Plaintext API key. Defaults to `config.apiKey`. */
    apiKey?: string;
    /** Override the base URL. Defaults to `config.baseUrl` (production). */
    baseUrl?: string;
    /** Custom fetch implementation. Defaults to `config.fetch` or the global `fetch`. */
    fetch?: typeof fetch;
};

// Query and body types — derived from the OpenAPI spec so they stay in
// sync as the API evolves. Re-export them so consumers can type their
// own helper functions without depending on openapi-fetch directly.
export type GeocodeSearchParams = NonNullable<paths['/search/geocode/v1/forward']['get']['parameters']['query']>;
export type GeocodeAutocompleteParams = NonNullable<paths['/search/geocode/v1/autocomplete']['get']['parameters']['query']>;
export type GeocodeReverseParams = NonNullable<paths['/search/geocode/v1/reverse']['get']['parameters']['query']>;
export type RouteRequest = NonNullable<paths['/directions/v1']['post']['requestBody']>['content']['application/json'];
export type MatrixRequest = NonNullable<paths['/directions-matrix/v1']['post']['requestBody']>['content']['application/json'];
export type IsochroneRequest = NonNullable<paths['/isochrone/v1']['post']['requestBody']>['content']['application/json'];
export type MapMatchingRequest = NonNullable<paths['/map-matching/v1']['post']['requestBody']>['content']['application/json'];
export type OptimizedRouteRequest = NonNullable<paths['/optimized-route/v1']['post']['requestBody']>['content']['application/json'];
export type ElevationRequest = NonNullable<paths['/elevation/v1']['post']['requestBody']>['content']['application/json'];

export type SignedTileUrl = paths['/tiles/v1/token']['get']['responses'][200]['content']['application/json'];
export type PlaceFeatureCollection = paths['/search/geocode/v1/forward']['get']['responses'][200]['content']['application/json'];
export type RouteResponse = paths['/directions/v1']['post']['responses'][200]['content']['application/json'];
export type MatrixResponse = paths['/directions-matrix/v1']['post']['responses'][200]['content']['application/json'];
export type IsochroneResponse = paths['/isochrone/v1']['post']['responses'][200]['content']['application/json'];
export type ElevationResponse = paths['/elevation/v1']['post']['responses'][200]['content']['application/json'];

export function createClient(options: MapChiefClientOptions = {}) {
    const apiKey = options.apiKey ?? config.apiKey;
    if (!apiKey) {
        throw new Error('createClient: set config.apiKey or pass apiKey in options');
    }

    const serializeQuery = createQuerySerializer();
    const client = createOpenApiClient<paths>({
        baseUrl: options.baseUrl ?? config.baseUrl,
        fetch: options.fetch ?? config.fetch,
        headers: {
            Authorization: `Bearer ${apiKey}`,
        },
        // Every call says which SDK version it comes from.
        querySerializer: (query) =>
            [serializeQuery(query), `client=${encodeURIComponent(clientName())}`].filter(Boolean).join('&'),
    });

    return {
        /** Underlying openapi-fetch client, for endpoints not wrapped below. */
        raw: client,

        tiles: {
            /**
             * Sign a single short-lived URL for the basemap. Low-level
             * primitive — to render a map, use the `Map` class from the main
             * `@chieftools/mapchief` entry, which opens and refreshes a tile session
             * for you.
             */
            async token() {
                return client.GET('/tiles/v1/token');
            },
        },

        geocode: {
            /** Forward geocode — turn a place name or address into coordinates. */
            async search(params: GeocodeSearchParams) {
                return client.GET('/search/geocode/v1/forward', { params: { query: params } });
            },
            /** Type-ahead variant, billed at 0.1 unit per call. */
            async autocomplete(params: GeocodeAutocompleteParams) {
                return client.GET('/search/geocode/v1/autocomplete', { params: { query: params } });
            },
            /** Reverse geocode — coordinates to the nearest named place. */
            async reverse(params: GeocodeReverseParams) {
                return client.GET('/search/geocode/v1/reverse', { params: { query: params } });
            },
        },

        /** Turn-by-turn directions between two or more waypoints. */
        async route(body: RouteRequest) {
            return client.POST('/directions/v1', { body });
        },

        /** Travel-time matrix. Capped at `M × N ≤ 2500`. */
        async matrix(body: MatrixRequest) {
            return client.POST('/directions-matrix/v1', { body });
        },

        /** Reachable-area polygons. Capped at `L × C ≤ 4`. */
        async isochrone(body: IsochroneRequest) {
            return client.POST('/isochrone/v1', { body });
        },

        /** Snap a noisy GPS trace to the road network. Trace capped at 100 points. */
        async mapMatching(body: MapMatchingRequest) {
            return client.POST('/map-matching/v1', { body });
        },

        /** Optimal visiting order over multiple waypoints. Capped at 20 locations. */
        async optimizedRoute(body: OptimizedRouteRequest) {
            return client.POST('/optimized-route/v1', { body });
        },

        /**
         * Ground elevation for discrete `points` (≤ 512) or along a route
         * given as `encodedPolyline` (resampled to `samples` evenly-spaced
         * points, default 256 / max 1000). Send a whole GPS track as a
         * polyline rather than thousands of points.
         */
        async elevation(body: ElevationRequest) {
            return client.POST('/elevation/v1', { body });
        },
    };
}

export type MapChiefClient = ReturnType<typeof createClient>;

// Static map image URLs — pure string building, no network or map library.
export * from './static.js';

// Map label languages (used by `staticMapUrl` + `new Map({ language })`).
export { SUPPORTED_LANGUAGES, type Language, type MapLanguage } from './language.js';

// The names these types had in `@rijwind/sdk`, so code that moves over only changes its imports.
/** @deprecated Use `MapChiefClientOptions`. */
export type RijwindClientOptions = MapChiefClientOptions;
/** @deprecated Use `MapChiefClient`. */
export type RijwindClient = MapChiefClient;
