/**
 * Where a map gets its tile token — kept free of the DOM and of maplibre-gl so it can be tested as it is.
 *
 * By default a map asks `/tiles/v1/token` with your API key: the first token of a map session is billed
 * (1 unit), refreshes are free. With `tokenUrl` it asks your own endpoint instead — one that holds the key on
 * your server, or that bills nothing at all — and needs no `apiKey` in the browser. Both the 3D map and the
 * standard map fetch `tokenUrl` the same way: a plain GET with no `Authorization` header, which carries cookies
 * only to your own origin. An endpoint on another origin must authenticate the request by its URL (a signed
 * URL, say) and answer with CORS.
 */
import type { BuildingsAccess } from './buildings.js';
import type { TrafficAccess } from './traffic.js';

export type TokenOptions = {
    /** Plaintext API key; not needed with `tokenUrl`. */
    apiKey?: string;
    /** Your own tile-token endpoint (see the module docs). */
    tokenUrl?: string;
    /** Where the traffic layer gets its grant. Default: the token endpoint with `traffic=` added. */
    trafficTokenUrl?: string;
    /** `{z}/{x}/{y}` terrain tile template for the elevation contours and 3D buildings on terrain. Default:
     *  `/tiles/v1/terrain` with the API key; without a key (with `tokenUrl`) there are no contours. */
    terrainTileUrl?: string;
};

/** Appends one query parameter to a URL that may or may not have a query already. */
export function withParam(url: string, name: string, value: string): string {
    return `${url}${url.includes('?') ? '&' : '?'}${name}=${encodeURIComponent(value)}`;
}

/** What a token request goes to: the URL (before `session=`) and its headers. */
export function tokenRequest(o: TokenOptions, baseUrl: string): { url: string; headers: Record<string, string> } {
    if (o.tokenUrl) return { url: o.tokenUrl, headers: { Accept: 'application/json' } };
    if (!o.apiKey) throw new Error('Map Chief: set config.apiKey or pass apiKey (or tokenUrl) in options');
    return {
        url: `${baseUrl.replace(/\/$/, '')}/tiles/v1/token`,
        headers: { Authorization: `Bearer ${o.apiKey}`, Accept: 'application/json' },
    };
}

/** The token endpoint as the 3D map takes it (it fetches the token itself, so the key rides in the query). */
export function engineTokenUrls(o: TokenOptions, baseUrl: string): { tokenUrl: string; trafficTokenUrl?: string } {
    const tokenUrl = o.tokenUrl ?? withParam(tokenRequest(o, baseUrl).url, 'key', o.apiKey!);
    return o.trafficTokenUrl ? { tokenUrl, trafficTokenUrl: o.trafficTokenUrl } : { tokenUrl };
}

/** The terrain tile template, or null when there is none (no key and no `terrainTileUrl`). */
export function terrainTileTemplate(o: TokenOptions, baseUrl: string): string | null {
    if (o.terrainTileUrl) return o.terrainTileUrl;
    if (o.tokenUrl || !o.apiKey) return null;
    return `${baseUrl.replace(/\/$/, '')}/tiles/v1/terrain/{z}/{x}/{y}?key=${encodeURIComponent(o.apiKey)}`;
}

/**
 * The traffic grant in an answer: a token response's `traffic` block or a bare grant (an endpoint like
 * `trafficTokenUrl`), camelCase or snake_case. Null when there is none.
 */
export function parseTrafficGrant(body: unknown): TrafficAccess | null {
    const b = body as Record<string, unknown> | null;
    const g = ((b?.traffic as Record<string, unknown> | undefined) ?? b) as Record<string, unknown> | null;
    const baseUrl = g?.baseUrl ?? g?.base_url;
    if (!g || typeof baseUrl !== 'string' || typeof g.query !== 'string') return null;
    const expires = g.expiresAt ?? g.expires_at;
    return {
        baseUrl: baseUrl.replace(/\/$/, ''),
        query: g.query,
        ...(typeof expires === 'number' ? { expiresAt: expires } : {}),
        countries: Array.isArray(g.countries) ? g.countries.map((c) => String(c).toUpperCase()) : [],
    };
}

/** The token response's `buildings` block, in either spelling (`baseUrl` from the API, `base_url` from an endpoint that
 *  reshapes the answer); null when it is missing or incomplete. */
export function parseBuildingsAccess(raw: unknown): BuildingsAccess | null {
    if (!raw || typeof raw !== 'object') return null;
    const { base_url, expires_at, ...rest } = raw as Record<string, unknown>;
    const baseUrl = rest.baseUrl ?? base_url;
    if (typeof baseUrl !== 'string') return null;
    return { ...rest, baseUrl, expiresAt: rest.expiresAt ?? expires_at } as unknown as BuildingsAccess;
}
