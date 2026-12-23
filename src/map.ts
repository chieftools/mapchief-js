/**
 * `Map` — a drop-in MapLibre map wired to the Map Chief basemap.
 *
 * Extends `maplibre-gl`'s `Map`, so every MapLibre method, event, and option
 * works unchanged. On top, it:
 *   - registers the pmtiles protocol (once, process-wide),
 *   - opens a billed tile session and keeps its signed URL fresh in the
 *     background (one unit per map view; refreshes are free),
 *   - loads one of the ready-made themes (or your own style),
 * all from a single `apiKey`. You never touch signed URLs, sessions, or the
 * pmtiles wiring.
 *
 * ```ts
 * import { Map, MapStyle, config } from "@chieftools/mapchief";
 * import "@chieftools/mapchief/style.css";
 *
 * config.apiKey = "rw_live_…";
 * const map = new Map({ container: "map", style: MapStyle.STREETS, center: [4.9, 52.37], zoom: 10 });
 * ```
 */
import { Map as MaplibreMap, addProtocol, type MapOptions as MlMapOptions } from 'maplibre-gl';
import { FetchSource, PMTiles, Protocol, type RangeResponse, type Source } from 'pmtiles';

import { config } from './config.js';
import {
    BOOTSTRAP_STYLE,
    injectImagery,
    injectTerrain,
    MapStyle,
    resolveStyle,
    TERRAIN_SOURCE,
    type ImageryEntry,
    defaultBuildingsColor,
    isHostedStyle,
    styleDefaults,
    type StyleInput,
} from './style.js';
import { injectContours, type ContourHandle } from './contours.js';
import { attachTraffic, type TrafficAccess, type TrafficHandle, type TrafficOptions } from './traffic.js';
import { parseBuildingsAccess, parseTrafficGrant, terrainTileTemplate, tokenRequest, withParam, type TokenOptions } from './token.js';
import {
    BUILDINGS_MIN_ZOOM,
    intersectsBuildingsCoverage,
    registerBuildingsCoverage,
} from './buildings-coverage.js';
// Type-only: the heavy rendering module (three.js) is loaded lazily via a
// dynamic import the first time the viewport can actually show buildings.
import type { BuildingsAccess, BuildingsHandle, BuildingsOptions } from './buildings.js';
import {
    applyLanguageToStyle,
    DEFAULT_LANGUAGE,
    isNameTextField,
    langTextField,
    normalizeLanguage,
    type MapLanguage,
} from './language.js';

/** Refresh at 80% of the token's lifetime, but never sooner than this floor. */
const MIN_REFRESH_MS = 15_000;
/** Retry delay after a failed refresh — the live URL is valid until it
 *  actually expires, so a transient failure isn't fatal. */
const REFRESH_RETRY_MS = 30_000;

// MapLibre's pmtiles protocol handler is a process-global singleton:
// `addProtocol` must run exactly once. Register lazily, reuse the instance.
let sharedProtocol: Protocol | null = null;
function ensureProtocol(): Protocol {
    if (!sharedProtocol) {
        sharedProtocol = new Protocol();
        addProtocol('pmtiles', sharedProtocol.tile);
    }
    return sharedProtocol;
}

type TokenPayload = {
    url: string;
    expiresAt?: number;
    expires_at?: number;
    terrainUrl?: string;
    terrain_url?: string;
    satelliteUrl?: string;
    satellite_url?: string;
    satelliteNlUrl?: string;
    satellite_nl_url?: string;
    satelliteBaseUrl?: string;
    satellite_base_url?: string;
    satelliteOceanUrl?: string;
    satellite_ocean_url?: string;
    satelliteBesUrl?: string;
    satellite_bes_url?: string;
    traffic?: TrafficAccess;
    buildings?: unknown;
    /** Every satellite / aerial archive in the session, bottom → top. */
    imagery?: Array<ImageryEntry & { url: string }>;
};

type ManagedSession = {
    archiveKey: string;
    /** Key of the terrain (raster-dem) archive, refreshed in the same session. */
    terrainArchiveKey: string;
    /** Keys of the satellite raster archives (global + NL aerial), refreshed
     *  in the same session. Reading their bytes errors if the issuer signs no
     *  satellite URLs (imagery not deployed for this environment). */
    satelliteArchiveKey: string;
    satelliteNlArchiveKey: string;
    /** Global base imagery (ocean bathymetry + polar ice). Belongs UNDER the
     *  satellite archive — the mosaic is land-only. */
    satelliteBaseArchiveKey: string;
    /** Water-only overlay drawn ABOVE the mosaic (Sentinel covers water
     *  poorly). Fade it out past ~z9. */
    satelliteOceanArchiveKey: string;
    /** Caribbean NL aerial — its own archive (z21 vs the mainland's z18). */
    satelliteBesArchiveKey: string;
    /** The session's imagery list (`imagery[]` on the token response) — empty
     *  until the first token, or with an issuer that predates it. */
    imagery: () => ImageryEntry[];
    /** Register (once) and return the archive key for one `imagery[]` entry,
     *  refreshed with the session like every other archive. */
    imageryArchiveKey: (id: string) => string;
    /** Force the first token fetch (lazy). Resolves once a token — and thus
     *  the traffic grant, if requested — is available. */
    ensureToken: () => Promise<void>;
    /** Ensure the session carries a traffic grant for `param` (`'1'` or a
     *  country list). If traffic wasn't requested at construction, this
     *  re-fetches a traffic-enabled token — which is what ticks the +1 unit
     *  server-side. Resolves once the grant is present. */
    ensureTraffic: (param: string) => Promise<void>;
    /** Latest traffic access block, or null when traffic wasn't requested /
     *  granted. Re-read after each refresh. */
    trafficAccess: () => TrafficAccess | null;
    /** Latest 3D-buildings access block — always carried by the token
     *  response (free within the session). Re-read after each refresh. */
    buildingsAccess: () => BuildingsAccess | null;
    destroy: () => void;
};

/**
 * Register a pmtiles archive whose signed URL is fetched lazily (on the first
 * byte request) and refreshed in the background. Lazy so the `Map`
 * constructor stays synchronous and a map that never renders never spends a
 * unit. Uses the bundled pmtiles and authenticates with the API key, or asks
 * the caller's `tokenUrl` (token.ts).
 */
function openSession(
    tokens: TokenOptions,
    protocol: Protocol,
    initialTraffic: string | null,
): ManagedSession {
    // `/tiles/v1/token` with the API key, or the caller's own `tokenUrl` (token.ts).
    const { url: issuerUrl, headers } = tokenRequest(tokens, config.baseUrl);
    const fetchImpl = config.fetch ?? fetch;
    const sessionId = crypto.randomUUID();
    const archiveKey = `rijwind-${sessionId}`;
    const terrainArchiveKey = `rijwind-terrain-${sessionId}`;
    const satelliteArchiveKey = `rijwind-satellite-${sessionId}`;
    const satelliteNlArchiveKey = `rijwind-satellite-nl-${sessionId}`;
    const satelliteBaseArchiveKey = `rijwind-satellite-base-${sessionId}`;
    const satelliteOceanArchiveKey = `rijwind-satellite-ocean-${sessionId}`;
    const satelliteBesArchiveKey = `rijwind-satellite-bes-${sessionId}`;

    let inner: FetchSource | null = null;
    let innerTerrain: FetchSource | null = null;
    let innerSatellite: FetchSource | null = null;
    let innerSatelliteBase: FetchSource | null = null;
    let innerSatelliteOcean: FetchSource | null = null;
    let innerSatelliteBes: FetchSource | null = null;
    let innerSatelliteNl: FetchSource | null = null;
    let trafficAccess: TrafficAccess | null = null;
    let buildingsAccess: BuildingsAccess | null = null;
    /** Latest `imagery[]`: metadata + signed URL per registry id. */
    let imagery: Array<ImageryEntry & { url: string }> = [];
    /** Archives registered for `imagery[]` entries the hosted styles don't
     *  name (countries added after this SDK version). */
    const imagerySources = new globalThis.Map<string, { key: string; inner: FetchSource | null }>();
    let traffic = initialTraffic;
    let firstTokenPromise: Promise<void> | null = null;
    let trafficPromise: Promise<void> | null = null;
    let destroyed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function fetchToken(): Promise<{
        url: string;
        expiresAt: number | null;
        terrainUrl: string | null;
        satelliteUrl: string | null;
        satelliteNlUrl: string | null;
        satelliteBaseUrl: string | null;
        satelliteOceanUrl: string | null;
        satelliteBesUrl: string | null;
    }> {
        let url = withParam(issuerUrl, 'session', sessionId);
        // The traffic grant rides on the token unless it has its own endpoint (`trafficTokenUrl`).
        if (traffic && !tokens.trafficTokenUrl) url = withParam(url, 'traffic', traffic);
        const res = await fetchImpl(url, { headers });
        if (!res.ok) {
            throw new Error(`tiles-token returned ${res.status}`);
        }
        const payload = (await res.json()) as TokenPayload;
        const raw = payload.expiresAt ?? payload.expires_at;
        // The traffic + buildings grants refresh with the session; keep the latest.
        if (traffic && tokens.trafficTokenUrl) {
            const grant = await fetchImpl(withParam(tokens.trafficTokenUrl, 'session', sessionId), { headers });
            if (!grant.ok) throw new Error(`traffic token returned ${grant.status}`);
            trafficAccess = parseTrafficGrant(await grant.json()) ?? trafficAccess;
        } else {
            trafficAccess = parseTrafficGrant(payload) ?? trafficAccess;
        }
        const buildings = parseBuildingsAccess(payload.buildings);
        buildingsAccess = buildings ?? buildingsAccess;
        // New LoD2 countries' boxes, for the lazy-load gate.
        registerBuildingsCoverage(buildings?.coverage);
        if (Array.isArray(payload.imagery)) {
            imagery = payload.imagery.filter(
                (e) => typeof e?.id === 'string' && typeof e?.url === 'string',
            );
            for (const entry of imagery) {
                const registered = imagerySources.get(entry.id);
                if (registered?.inner) registered.inner.url = entry.url;
            }
        }
        return {
            url: payload.url,
            expiresAt: typeof raw === 'number' ? raw : null,
            terrainUrl: payload.terrainUrl ?? payload.terrain_url ?? null,
            satelliteUrl: payload.satelliteUrl ?? payload.satellite_url ?? null,
            satelliteNlUrl: payload.satelliteNlUrl ?? payload.satellite_nl_url ?? null,
            satelliteBaseUrl:
                payload.satelliteBaseUrl ?? payload.satellite_base_url ?? null,
            satelliteOceanUrl:
                payload.satelliteOceanUrl ?? payload.satellite_ocean_url ?? null,
            satelliteBesUrl:
                payload.satelliteBesUrl ?? payload.satellite_bes_url ?? null,
        };
    }

    /** Apply a fresh token to every live archive source. */
    function applyUrls(next: {
        url: string;
        terrainUrl: string | null;
        satelliteUrl: string | null;
        satelliteNlUrl: string | null;
        satelliteBaseUrl: string | null;
        satelliteOceanUrl: string | null;
        satelliteBesUrl: string | null;
    }): void {
        if (inner) inner.url = next.url;
        if (innerTerrain && next.terrainUrl) innerTerrain.url = next.terrainUrl;
        if (innerSatellite && next.satelliteUrl) innerSatellite.url = next.satelliteUrl;
        if (innerSatelliteNl && next.satelliteNlUrl) {
            innerSatelliteNl.url = next.satelliteNlUrl;
        }
        if (innerSatelliteBase && next.satelliteBaseUrl) {
            innerSatelliteBase.url = next.satelliteBaseUrl;
        }
        if (innerSatelliteOcean && next.satelliteOceanUrl) {
            innerSatelliteOcean.url = next.satelliteOceanUrl;
        }
        if (innerSatelliteBes && next.satelliteBesUrl) {
            innerSatelliteBes.url = next.satelliteBesUrl;
        }
    }

    function scheduleRefresh(expiresAt: number | null) {
        if (timer) clearTimeout(timer);
        if (destroyed || expiresAt == null) return;
        const msUntilExpiry = expiresAt * 1000 - Date.now();
        timer = setTimeout(() => void refresh(), Math.max(MIN_REFRESH_MS, msUntilExpiry * 0.8));
    }

    async function refresh() {
        if (destroyed) return;
        try {
            const next = await fetchToken();
            if (destroyed) return;
            applyUrls(next);
            scheduleRefresh(next.expiresAt);
        } catch (err) {
            if (destroyed) return;
            console.error('mapchief: tile token refresh failed', err);
            timer = setTimeout(() => void refresh(), REFRESH_RETRY_MS);
        }
    }

    async function ensureToken(): Promise<void> {
        if (inner) return;
        if (!firstTokenPromise) {
            firstTokenPromise = (async () => {
                const first = await fetchToken();
                inner = new FetchSource(first.url);
                if (first.terrainUrl) innerTerrain = new FetchSource(first.terrainUrl);
                if (first.satelliteUrl) innerSatellite = new FetchSource(first.satelliteUrl);
                if (first.satelliteNlUrl) {
                    innerSatelliteNl = new FetchSource(first.satelliteNlUrl);
                }
                if (first.satelliteBaseUrl) {
                    innerSatelliteBase = new FetchSource(first.satelliteBaseUrl);
                }
                if (first.satelliteOceanUrl) {
                    innerSatelliteOcean = new FetchSource(first.satelliteOceanUrl);
                }
                if (first.satelliteBesUrl) {
                    innerSatelliteBes = new FetchSource(first.satelliteBesUrl);
                }
                scheduleRefresh(first.expiresAt);
            })();
        }
        await firstTokenPromise;
    }

    async function ensureTraffic(param: string): Promise<void> {
        await ensureToken();
        if (trafficAccess) return; // already granted (requested at construction)
        // Not requested at construction — upgrade the session by re-fetching a
        // traffic-enabled token. The server ticks +1 unit on this first
        // traffic mint for the session (its own marker); a later refresh with
        // the same session is free.
        if (!trafficPromise) {
            traffic = param;
            trafficPromise = (async () => {
                const next = await fetchToken();
                if (destroyed) return;
                applyUrls(next);
                scheduleRefresh(next.expiresAt);
            })();
        }
        await trafficPromise;
    }

    const source: Source = {
        getKey: () => archiveKey,
        getBytes: async (
            offset: number,
            length: number,
            signal?: AbortSignal,
            etag?: string,
        ): Promise<RangeResponse> => {
            await ensureToken();
            return inner!.getBytes(offset, length, signal, etag);
        },
    };
    protocol.add(new PMTiles(source));

    // Terrain archive — shares the session token; only fetches bytes once a
    // hillshade layer or `setTerrain3D` references its source.
    const terrainSource: Source = {
        getKey: () => terrainArchiveKey,
        getBytes: async (
            offset: number,
            length: number,
            signal?: AbortSignal,
            etag?: string,
        ): Promise<RangeResponse> => {
            await ensureToken();
            if (!innerTerrain) {
                throw new Error('mapchief: this tile-token issuer returned no terrain URL');
            }
            return innerTerrain.getBytes(offset, length, signal, etag);
        },
    };
    protocol.add(new PMTiles(terrainSource));

    // Satellite archives — same lazy shape as terrain: registered up front,
    // bytes only flow once a Satellite/Hybrid style references them, and a
    // clear error surfaces when the issuer signs no satellite URLs.
    const satelliteSources: Array<[string, () => FetchSource | null]> = [
        [satelliteArchiveKey, () => innerSatellite],
        [satelliteNlArchiveKey, () => innerSatelliteNl],
        [satelliteBaseArchiveKey, () => innerSatelliteBase],
        [satelliteOceanArchiveKey, () => innerSatelliteOcean],
        [satelliteBesArchiveKey, () => innerSatelliteBes],
    ];
    for (const [key, current] of satelliteSources) {
        const source: Source = {
            getKey: () => key,
            getBytes: async (
                offset: number,
                length: number,
                signal?: AbortSignal,
                etag?: string,
            ): Promise<RangeResponse> => {
                await ensureToken();
                const src = current();
                if (!src) {
                    throw new Error(
                        'mapchief: this tile-token issuer returned no satellite URL — satellite imagery is not available here yet',
                    );
                }
                return src.getBytes(offset, length, signal, etag);
            },
        };
        protocol.add(new PMTiles(source));
    }

    function imageryArchiveKey(id: string): string {
        const existing = imagerySources.get(id);
        if (existing) return existing.key;
        const slot: { key: string; inner: FetchSource | null } = {
            key: `rijwind-img-${id.replace(/[^a-z0-9-]/gi, '')}-${sessionId}`,
            inner: null,
        };
        imagerySources.set(id, slot);
        protocol.add(
            new PMTiles({
                getKey: () => slot.key,
                getBytes: async (
                    offset: number,
                    length: number,
                    signal?: AbortSignal,
                    etag?: string,
                ): Promise<RangeResponse> => {
                    await ensureToken();
                    if (!slot.inner) {
                        const url = imagery.find((e) => e.id === id)?.url;
                        if (!url) {
                            throw new Error(`rijwind: imagery '${id}' is not in this session`);
                        }
                        slot.inner = new FetchSource(url);
                    }
                    return slot.inner.getBytes(offset, length, signal, etag);
                },
            }),
        );
        return slot.key;
    }

    return {
        archiveKey,
        terrainArchiveKey,
        satelliteArchiveKey,
        satelliteNlArchiveKey,
        satelliteBaseArchiveKey,
        satelliteOceanArchiveKey,
        satelliteBesArchiveKey,
        imagery: () => imagery.map(({ url: _url, ...entry }) => entry),
        imageryArchiveKey,
        ensureToken,
        ensureTraffic,
        trafficAccess: () => trafficAccess,
        buildingsAccess: () => buildingsAccess,
        destroy: () => {
            destroyed = true;
            if (timer) clearTimeout(timer);
            protocol.tiles.delete(archiveKey);
            protocol.tiles.delete(terrainArchiveKey);
            protocol.tiles.delete(satelliteArchiveKey);
            protocol.tiles.delete(satelliteNlArchiveKey);
            protocol.tiles.delete(satelliteBaseArchiveKey);
            protocol.tiles.delete(satelliteOceanArchiveKey);
            protocol.tiles.delete(satelliteBesArchiveKey);
            for (const { key } of imagerySources.values()) protocol.tiles.delete(key);
        },
    };
}

export type MapChiefMapOptions = Omit<MlMapOptions, 'style'> & {
    /** A ready-made `MapStyle`, your own style URL, or a style object.
     *  Defaults to `MapStyle.STREETS`. */
    style?: StyleInput;
    /** API key for this map. Defaults to `config.apiKey`. Not needed with `tokenUrl`. */
    apiKey?: string;
    /** Your own tile-token endpoint instead of `/tiles/v1/token` with the API key: one on your server that holds
     *  the key (so it never reaches the browser), or one that bills nothing. It answers as `/tiles/v1/token` does.
     *  Fetched with a plain GET, no `Authorization` header (cookies go only to your own origin); `session=` (and
     *  `traffic=` for the traffic layer) are appended. The same on the 3D map (`createMap`). */
    tokenUrl?: string;
    /** With `tokenUrl`: where the traffic layer gets its grant (`{ baseUrl, query, expiresAt, countries }`, bare or
     *  as a token response's `traffic` block). Default: `tokenUrl` with `traffic=` added. */
    trafficTokenUrl?: string;
    /** `{z}/{x}/{y}` terrain tile template for the contour lines (and 3D buildings on 3D terrain). Default: the API
     *  key's `/tiles/v1/terrain`; with `tokenUrl` and no key the map draws no contour lines unless you set this.
     *  */
    terrainTileUrl?: string;
    /** Label language. A code like `'en'` shows that language, falling back to
     *  the local name; `'local'` shows native names. Change it later with
     *  `map.setLanguage(...)`. Defaults to `config.language`, else `'en'`.
     *  Your own style keeps its own labels unless you set a language. */
    language?: MapLanguage;
    /** Add a hillshade (shaded-relief) layer to the basemap. Off by default,
     *  on for `MapStyle.OUTDOOR`. For tilted 3D terrain, call
     *  `map.setTerrain3D(true)`. */
    terrain?: boolean;
    /** Add elevation **contour lines** (generated in the browser from the
     *  terrain data). Off by default, on for `MapStyle.OUTDOOR`. Part of the
     *  same map session, so no extra quota cost. */
    contours?: boolean;
    /** Show the **live traffic layer** (congestion-coloured roads +
     *  incidents). `true` enables it for every available country; a
     *  `TrafficOptions` object narrows it (`{ countries: ['NL'] }`,
     *  `{ incidents: false }`, …). Adds **1 unit per map session** — the
     *  layer opts the session into traffic at token time. Toggle later with
     *  `map.enableTraffic()` / `map.disableTraffic()`. */
    traffic?: boolean | TrafficOptions;
    /** Show **3D buildings** (real roof shapes) where coverage exists.
     *  **On by default on the Streets colour family** (off on `OUTDOOR` —
     *  pass `true` to opt in there); pass `false` to opt out, or a
     *  `BuildingsOptions` object to tune (`{ color: '#333' }`,
     *  `{ countries: ['NL'] }`, …).
     *  Free within the map session (no extra quota cost). The rendering
     *  module loads lazily, only when the map actually reaches a covered
     *  area at street zoom — maps elsewhere pay nothing. Works together
     *  with 3D terrain (the buildings ride on the terrain mesh); toggle at
     *  runtime with `map.setBuildings(...)`. */
    buildings?: boolean | BuildingsOptions;
};


/** Resolve the constructor `traffic` option to a `?traffic=` query value
 *  (all countries = `1`, or a comma list) or null when it's off. */
function trafficParam(traffic: boolean | TrafficOptions | undefined): string | null {
    if (!traffic) return null;
    if (traffic === true) return '1';
    const countries = traffic.countries;
    return countries && countries.length > 0 ? countries.join(',') : '1';
}

/**
 * Maps whose hosted basemap style has been handed to MapLibre (or failed to
 * load). Until then the map runs on the empty `BOOTSTRAP_STYLE`, and MapLibre
 * would report it loaded within a frame: `load` and `style.load` would fire on
 * the empty style, and whatever a customer adds in those handlers (the usual
 * `map.on('load', () => map.addLayer(…))`) would be dropped by the swap to the
 * real style. A WeakSet rather than a private field because MapLibre's
 * constructor may already call the overrides below.
 */
const basemapSet = new WeakSet<object>();

/** The hosted styles with a dark map, where the map's own chrome (the credit) is drawn dark too. */
export function isDarkStyle(style: StyleInput | undefined): boolean {
    return style === MapStyle.DARK || style === MapStyle.BLACK;
}

export class Map extends MaplibreMap {
    #session: ManagedSession;
    #protocol: Protocol;
    /** `{z}/{x}/{y}` terrain tiles for contours / buildings elevation, or null (token.ts). */
    #terrainTileUrl: string | null;
    #language: string | null;
    /** False while the language is only the default: a customer's own style
     *  then keeps its own labels (only the hosted styles get the default). */
    #languageSet: boolean;
    #terrain: boolean;
    #contours: boolean;
    /** The constructor's `terrain` / `contours` / `buildings`, to work out a new hosted style's defaults. */
    #asked: { terrain?: boolean; contours?: boolean; buildings?: boolean | BuildingsOptions };
    #contourHandle: ContourHandle | null = null;
    #trafficOptions: TrafficOptions | null;
    #trafficHandle: TrafficHandle | null = null;
    /** `false` = opted out; otherwise the (possibly empty) options object. */
    #buildings: BuildingsOptions | false;
    #buildingsHandle: BuildingsHandle | null = null;
    #buildingsStarting = false;
    /** Bumped by every `setStyle(MapStyle.…)`: an older style still on its way is dropped. */
    #styleSwitches = 0;

    constructor(options: MapChiefMapOptions) {
        const tokens: TokenOptions = {
            apiKey: options.apiKey ?? (config.apiKey || undefined),
            tokenUrl: options.tokenUrl,
            trafficTokenUrl: options.trafficTokenUrl,
            terrainTileUrl: options.terrainTileUrl,
        };
        // Throws without a key or a token URL.
        tokenRequest(tokens, config.baseUrl);

        const protocol = ensureProtocol();
        // The traffic grant is requested at token time, so resolve the option
        // before opening the session.
        const session = openSession(tokens, protocol, trafficParam(options.traffic));

        // Boot synchronously with an empty style, then swap in the real one
        // once its JSON is fetched and the archive key is substituted.
        const {
            apiKey: _apiKey,
            tokenUrl: _tokenUrl,
            trafficTokenUrl: _trafficTokenUrl,
            terrainTileUrl: _terrainTileUrl,
            style: styleInput,
            language,
            terrain,
            contours,
            traffic,
            buildings,
            attributionControl,
            ...mapOptions
        } = options;
        // MapLibre's own credit, shown unless asked otherwise (an explicit `undefined` would turn it off).
        super({ ...mapOptions, attributionControl: attributionControl ?? {}, style: BOOTSTRAP_STYLE });

        const style = styleInput ?? MapStyle.STREETS;

        this.#session = session;
        this.#protocol = protocol;
        this.#terrainTileUrl = terrainTileTemplate(tokens, config.baseUrl);
        this.#language = normalizeLanguage(language ?? config.language ?? DEFAULT_LANGUAGE);
        this.#languageSet = (language ?? config.language) != null;
        this.#asked = { terrain, contours, buildings };
        this.#trafficOptions = traffic === true ? {} : traffic ? traffic : null;
        const d = styleDefaults(style, this.#asked);
        this.#terrain = d.terrain;
        this.#contours = d.contours;
        this.#buildings = d.buildings;
        this.on('moveend', this.#maybeStartBuildings);
        this.on('zoomend', this.#maybeStartBuildings);

        void this.#applyStyle(style);
    }

    /** MapLibre's `loaded()`, false while the map still waits for its hosted
     *  style (so MapLibre fires `load` and `idle` only once that style is in). */
    override loaded(): boolean {
        return basemapSet.has(this) && super.loaded();
    }

    /** MapLibre's `isStyleLoaded()`, false while the hosted style is still on
     *  its way (`if (map.isStyleLoaded()) add(); else map.once('load', add)`). */
    override isStyleLoaded(): boolean | void {
        return basemapSet.has(this) ? super.isStyleLoaded() : false;
    }

    /** The empty bootstrap style's `style.load` is not passed on: the first
     *  `style.load` a listener sees is the hosted style's. */
    override fire(event: Parameters<MaplibreMap['fire']>[0], properties?: unknown): this {
        const type = typeof event === 'string' ? event : (event as { type?: string }).type;
        if (type === 'style.load' && !basemapSet.has(this)) return this;
        return super.fire(event, properties);
    }

    /** Tears down the map, its tile session (refresh timer + archive), the
     *  traffic layer, 3D buildings, and any contour protocols. */
    override remove(): void {
        this.#buildingsHandle?.destroy();
        this.#buildingsHandle = null;
        this.#trafficHandle?.destroy();
        this.#contourHandle?.destroy();
        this.#session.destroy();
        super.remove();
    }

    /**
     * Toggle **3D buildings** at runtime. `true` (or an options object)
     * enables them where coverage exists; `false` removes them. Free within
     * the map session. Returns `this`.
     */
    setBuildings(enabled: boolean | BuildingsOptions = true): this {
        if (enabled === false) {
            this.#buildings = false;
            this.#buildingsHandle?.destroy();
            this.#buildingsHandle = null;
            return this;
        }
        this.#buildings = {
            color: defaultBuildingsColor(MapStyle.STREETS),
            ...(enabled === true ? {} : enabled),
        };
        this.#maybeStartBuildings();
        return this;
    }

    /** Lazily attach the buildings layer the first time the viewport can
     *  actually show it: street zoom, inside a covered country, no 3D
     *  terrain. Cheap enough to run on every moveend. */
    #maybeStartBuildings = (): void => {
        if (this.#buildingsHandle || this.#buildingsStarting || this.#buildings === false) return;
        if ((this as unknown as { _removed?: boolean })._removed === true) return;
        if (this.getZoom() < BUILDINGS_MIN_ZOOM - 1) return;
        if (!this.isStyleLoaded()) return;
        const b = this.getBounds();
        const view: [number, number, number, number] = [
            b.getWest(),
            b.getSouth(),
            b.getEast(),
            b.getNorth(),
        ];
        if (!intersectsBuildingsCoverage(view, this.#buildings.countries)) return;

        this.#buildingsStarting = true;
        const opts = this.#buildings;
        void import('./buildings.js')
            .then(({ attachBuildings }) => {
                if (
                    this.#buildingsHandle ||
                    this.#buildings === false ||
                    (this as unknown as { _removed?: boolean })._removed === true
                ) {
                    return;
                }
                this.#buildingsHandle = attachBuildings(this, {
                    access: () => this.#session.buildingsAccess(),
                    ensureAccess: () => this.#session.ensureToken(),
                    terrainTileUrl: this.#terrainTileUrl,
                    instanceId: this.#session.archiveKey,
                    options: opts,
                    fetchImpl: config.fetch ?? fetch,
                });
            })
            .catch((err) => console.error('mapchief: failed to load 3D buildings module', err))
            .finally(() => {
                this.#buildingsStarting = false;
            });
    };


    /**
     * Show the live **traffic layer** — congestion-coloured roads + an
     * incident overlay — on top of the basemap. Idempotent (calling it again
     * updates nothing if already on). The layer was already paid for if
     * `traffic` was passed to the constructor; enabling it here for the first
     * time in a session adds **1 unit** to the session. Returns `this`.
     */
    enableTraffic(options: TrafficOptions = {}): this {
        if (this.#trafficHandle) return this;
        this.#trafficOptions = options;
        const param = trafficParam(options) ?? '1';
        const start = () => {
            if (this.#trafficHandle) return;
            this.#trafficHandle = attachTraffic(this, {
                access: () => this.#session.trafficAccess(),
                ensureAccess: () => this.#session.ensureTraffic(param),
                protocol: this.#protocol,
                instanceId: this.#session.archiveKey,
                options,
                fetchImpl: config.fetch ?? fetch,
            });
        };
        if (this.isStyleLoaded()) start();
        else this.once('idle', start);
        return this;
    }

    /** Remove the traffic layer (stops polling, drops its sources/layers).
     *  The unit already spent on the session isn't refunded. Returns `this`. */
    disableTraffic(): this {
        this.#trafficHandle?.destroy();
        this.#trafficHandle = null;
        return this;
    }

    /**
     * Switch the basemap label language at runtime — rewrites every name label
     * in place (no restyle, no flicker). `'local'` / `null` returns to native
     * names. Safe to call before the style finishes loading.
     */
    setLanguage(language: MapLanguage | null): this {
        this.#language = normalizeLanguage(language);
        this.#languageSet = true;
        this.#relabel();
        return this;
    }

    /** The current label language, or `null` for local/native. */
    getLanguage(): string | null {
        return this.#language;
    }

    /**
     * Toggle tilted **3D terrain**. Enabling raises relief from the elevation
     * data (adding the terrain source if your style doesn't already have it);
     * disabling flattens the map. Wire this to your own button — it's the
     * runtime "3D" toggle. Hillshade (flat shaded relief) is separate: pass
     * `terrain: true` to the constructor for that.
     */
    setTerrain3D(enabled: boolean, exaggeration = 1.2): this {
        const apply = () => {
            if (enabled) {
                if (!this.getSource(TERRAIN_SOURCE)) {
                    this.addSource(TERRAIN_SOURCE, {
                        type: 'raster-dem',
                        url: `pmtiles://${this.#session.terrainArchiveKey}`,
                        tileSize: 512,
                        encoding: 'terrarium',
                        maxzoom: 12,
                    });
                }
                this.setTerrain({ source: TERRAIN_SOURCE, exaggeration });
            } else {
                this.setTerrain(null);
            }
        };
        if (this.isStyleLoaded()) apply();
        else this.once('idle', apply);
        return this;
    }

    /** Rewrite the live style's name labels to `#language` via setLayoutProperty. */
    #relabel(): void {
        let style: ReturnType<MaplibreMap['getStyle']> | undefined;
        try {
            style = this.getStyle();
        } catch {
            return; // style not ready yet (bootstrap) — nothing to relabel
        }
        if (!style?.layers) return;
        const tf = langTextField(this.#language);
        for (const layer of style.layers) {
            if (layer.type !== 'symbol') continue;
            const field = (layer.layout as Record<string, unknown> | undefined)?.['text-field'];
            if (isNameTextField(field)) {
                this.setLayoutProperty(layer.id, 'text-field', tf as never);
            }
        }
    }

    /**
     * MapLibre's `setStyle`; a hosted style (`MapStyle.DARK`, …) is loaded in this map's own tile session, as the
     * constructor does: the label language, hillshade and contour lines of Outdoor, 3D buildings and the traffic
     * layer come along, and markers and the camera stay (the 3D map's `setStyle('dark')` does the same). Add your
     * own sources and layers back on `style.load`, as with MapLibre.
     */
    override setStyle(style: Parameters<MaplibreMap['setStyle']>[0], options?: Parameters<MaplibreMap['setStyle']>[1]): this {
        // (MapLibre's constructor calls this before the fields below exist; it never passes a hosted style.)
        if (typeof style === 'string' && isHostedStyle(style) && basemapSet.has(this)) {
            this.#styleSwitches += 1;
            const d = styleDefaults(style, this.#asked);
            this.#terrain = d.terrain;
            this.#contours = d.contours;
            if (this.#asked.buildings === undefined) this.#buildings = d.buildings;
            void this.#applyStyle(style);
            return this;
        }
        return super.setStyle(style, options);
    }

    async #applyStyle(style: StyleInput): Promise<void> {
        const switchNo = this.#styleSwitches;
        // The dark Streets themes get dark map chrome (the credit chip; see style.css `.rijwind-dark`).
        this.getContainer().classList.toggle('rijwind-dark', isDarkStyle(style));
        try {
            const resolved = await resolveStyle(style, this.#session.archiveKey, config.fetch ?? fetch, {
                SATELLITE_URL: this.#session.satelliteArchiveKey,
                SATELLITE_NL_URL: this.#session.satelliteNlArchiveKey,
                SATELLITE_BASE_URL: this.#session.satelliteBaseArchiveKey,
                SATELLITE_OCEAN_URL: this.#session.satelliteOceanArchiveKey,
                SATELLITE_BES_URL: this.#session.satelliteBesArchiveKey,
            });
            // Satellite/Hybrid: add the archives of countries the hosted style
            // predates (from the token's `imagery[]`). Needs the first token,
            // which the map is about to fetch for its first tile anyway.
            if (style === MapStyle.SATELLITE || style === MapStyle.HYBRID) {
                await this.#session.ensureToken().catch(() => undefined);
                injectImagery(resolved, this.#session.imagery(), (id) =>
                    this.#session.imageryArchiveKey(id),
                );
            }
            // The map may have been removed while the style was loading;
            // maplibre marks `_removed` true after `.remove()`. A later
            // `setStyle` wins over this one.
            if ((this as unknown as { _removed?: boolean })._removed === true) return;
            if (switchNo !== this.#styleSwitches) return;
            // Bake the language into the style object so the first paint is
            // already localised (no flash of local labels then a relabel).
            // A customer's own style keeps its labels unless a language was
            // asked for (`language` / `config.language` / `setLanguage`).
            const hosted = typeof style === 'string' && (Object.values(MapStyle) as string[]).includes(style);
            if (hosted || this.#languageSet) {
                applyLanguageToStyle(resolved as { layers?: { type?: string; layout?: Record<string, unknown> }[] }, this.#language);
            }
            // Inject the terrain source (free until referenced) + an optional
            // hillshade layer, so `setTerrain3D` works and `terrain: true`
            // shows shaded relief.
            if (this.#session.terrainArchiveKey) {
                injectTerrain(resolved, this.#session.terrainArchiveKey, {
                    hillshade: this.#terrain,
                });
            }
            // Contour lines are generated browser-side by maplibre-contour from
            // the terrain DEM tile endpoint (key in the query — the worker
            // can't send a Bearer). Hillshade keeps reading the CDN pmtiles
            // archive above; only the contour generation hits the tile endpoint.
            // A style switch (`setStyle(MapStyle.…)`) gets its own contour protocol; the old one goes once the new
            // style is in, so the old style's last tile requests still find theirs.
            const oldContours = this.#contourHandle;
            this.#contourHandle = null;
            if (this.#contours && this.#terrainTileUrl) {
                this.#contourHandle = injectContours(resolved, {
                    terrainTileUrl: this.#terrainTileUrl,
                    // Unique protocol prefix per map and style switch (alphanumeric-only).
                    id: `rwc${this.#session.archiveKey.replace(/[^a-z0-9]/gi, '')}${this.#styleSwitches || ''}`,
                    demMaxZoom: 12,
                });
            }
            // From here on `load` / `style.load` / `loaded()` mean the hosted
            // style (see `basemapSet`). A full rebuild rather than a diff: the
            // empty bootstrap style has nothing worth keeping, and a rebuild
            // always fires `style.load` for the new style.
            // A style switch drops the old style's layers, and with them the traffic and buildings layers: their
            // handles go too, and come back on the new style below.
            const switching = basemapSet.has(this);
            if (switching) {
                this.#trafficHandle?.destroy();
                this.#trafficHandle = null;
                this.#buildingsHandle?.destroy();
                this.#buildingsHandle = null;
            }
            basemapSet.add(this);
            super.setStyle(resolved, { diff: false });
            oldContours?.destroy();
            // A map that opens already inside coverage never fires a
            // moveend — evaluate the buildings gate once the style settles.
            this.once('idle', () => this.#maybeStartBuildings());
            // Traffic layers add themselves to the live map (sources + layers
            // + polling), so wait until the style is applied.
            if (this.#trafficOptions) {
                const opts = this.#trafficOptions;
                const param = trafficParam(opts) ?? '1';
                this.once('idle', () => {
                    if ((this as unknown as { _removed?: boolean })._removed === true) return;
                    this.#trafficHandle ??= attachTraffic(this, {
                        access: () => this.#session.trafficAccess(),
                        ensureAccess: () => this.#session.ensureTraffic(param),
                        protocol: this.#protocol,
                        instanceId: this.#session.archiveKey,
                        options: opts,
                        fetchImpl: config.fetch ?? fetch,
                    });
                });
            }
        } catch (err) {
            // Without a basemap the map behaves as plain MapLibre on the empty
            // style: `load` fires on it as before.
            basemapSet.add(this);
            this.triggerRepaint();
            console.error('mapchief: failed to load basemap style', err);
        }
    }
}

// The names these types had in `@rijwind/sdk`, so code that moves over only changes its imports.
/** @deprecated Use `MapChiefMapOptions`. */
export type RijwindMapOptions = MapChiefMapOptions;
