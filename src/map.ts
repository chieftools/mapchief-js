/**
 * `Map` — a drop-in MapLibre map wired to the Map Chief basemap.
 *
 * Extends `maplibre-gl`'s `Map`, so every MapLibre method, event, and option
 * works unchanged. On top, it:
 *   - registers the pmtiles protocol (once, process-wide),
 *   - opens a billed tile session and keeps its signed URL fresh in the
 *     background (one unit per visitor per 24 hours; refreshes are free),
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
import { keepToken, withSession } from './session.js';
import { parseBuildingsAccess, terrainTileTemplate, tokenRequest, type TokenOptions } from './token.js';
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
    /** Force the first token fetch (lazy). Resolves once a token is available. */
    ensureToken: () => Promise<void>;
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
): ManagedSession {
    // `/tiles/v1/token` with the API key, or the caller's own `tokenUrl` (token.ts).
    const { url, headers } = tokenRequest(tokens, config.baseUrl);
    const fetchImpl = config.fetch ?? fetch;
    // All maps in a tab share the visitor's session; the archives are this map's own.
    const issuerUrl = withSession(url);
    const mapId = crypto.randomUUID();
    const archiveKey = `rijwind-${mapId}`;
    const terrainArchiveKey = `rijwind-terrain-${mapId}`;
    const satelliteArchiveKey = `rijwind-satellite-${mapId}`;
    const satelliteNlArchiveKey = `rijwind-satellite-nl-${mapId}`;
    const satelliteBaseArchiveKey = `rijwind-satellite-base-${mapId}`;
    const satelliteOceanArchiveKey = `rijwind-satellite-ocean-${mapId}`;
    const satelliteBesArchiveKey = `rijwind-satellite-bes-${mapId}`;

    let inner: FetchSource | null = null;
    let innerTerrain: FetchSource | null = null;
    let innerSatellite: FetchSource | null = null;
    let innerSatelliteBase: FetchSource | null = null;
    let innerSatelliteOcean: FetchSource | null = null;
    let innerSatelliteBes: FetchSource | null = null;
    let innerSatelliteNl: FetchSource | null = null;
    let buildingsAccess: BuildingsAccess | null = null;
    /** Latest `imagery[]`: metadata + signed URL per registry id. */
    let imagery: Array<ImageryEntry & { url: string }> = [];
    /** Archives registered for `imagery[]` entries the hosted styles don't
     *  name (countries added after this SDK version). */
    const imagerySources = new globalThis.Map<string, { key: string; inner: FetchSource | null }>();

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
        const res = await fetchImpl(issuerUrl, { headers });
        if (!res.ok) {
            throw new Error(`tiles-token returned ${res.status}`);
        }
        const payload = (await res.json()) as TokenPayload;
        const raw = payload.expiresAt ?? payload.expires_at;
        // The buildings grant refreshes with the session; keep the latest.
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

    const token = keepToken(async () => {
        const next = await fetchToken();
        if (inner) {
            applyUrls(next);
            return next.expiresAt;
        }
        inner = new FetchSource(next.url);
        if (next.terrainUrl) innerTerrain = new FetchSource(next.terrainUrl);
        if (next.satelliteUrl) innerSatellite = new FetchSource(next.satelliteUrl);
        if (next.satelliteNlUrl) innerSatelliteNl = new FetchSource(next.satelliteNlUrl);
        if (next.satelliteBaseUrl) innerSatelliteBase = new FetchSource(next.satelliteBaseUrl);
        if (next.satelliteOceanUrl) innerSatelliteOcean = new FetchSource(next.satelliteOceanUrl);
        if (next.satelliteBesUrl) innerSatelliteBes = new FetchSource(next.satelliteBesUrl);
        return next.expiresAt;
    });
    const ensureToken = token.ready;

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
            key: `rijwind-img-${id.replace(/[^a-z0-9-]/gi, '')}-${mapId}`,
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
        buildingsAccess: () => buildingsAccess,
        destroy: () => {
            token.stop();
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
     *  Fetched with a plain GET, no `Authorization` header (cookies go only to your own origin); `session=` is
     *  appended. The same on the 3D map (`createMap`). */
    tokenUrl?: string;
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
    /** Show **3D buildings** (real roof shapes) where coverage exists.
     *  **On by default on the Streets colour family** (off on `OUTDOOR` —
     *  pass `true` to opt in there); pass `false` to opt out, or a
     *  `BuildingsOptions` object to tune (`{ color: '#333' }`,
     *  `{ countries: ['NL'] }`, …).
     *  Free within the map session (no extra quota cost). The rendering
     *  module and the buildings load lazily, only when the map is tilted
     *  in a covered area at street zoom — a flat map, or one elsewhere,
     *  pays nothing. Works together with 3D terrain (the buildings ride on the terrain mesh); toggle at
     *  runtime with `map.setBuildings(...)`. */
    buildings?: boolean | BuildingsOptions;
};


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
            terrainTileUrl: options.terrainTileUrl,
        };
        // Throws without a key or a token URL.
        tokenRequest(tokens, config.baseUrl);

        const protocol = ensureProtocol();
        const session = openSession(tokens, protocol);

        // Boot synchronously with an empty style, then swap in the real one
        // once its JSON is fetched and the archive key is substituted.
        const {
            apiKey: _apiKey,
            tokenUrl: _tokenUrl,
            terrainTileUrl: _terrainTileUrl,
            style: styleInput,
            language,
            terrain,
            contours,
            buildings,
            attributionControl,
            ...mapOptions
        } = options;
        // MapLibre's own credit, shown unless asked otherwise (an explicit `undefined` would turn it off).
        super({ ...mapOptions, attributionControl: attributionControl ?? {}, style: BOOTSTRAP_STYLE });

        const style = styleInput ?? MapStyle.STREETS;

        this.#session = session;
        this.#terrainTileUrl = terrainTileTemplate(tokens, config.baseUrl);
        this.#language = normalizeLanguage(language ?? config.language ?? DEFAULT_LANGUAGE);
        this.#languageSet = (language ?? config.language) != null;
        this.#asked = { terrain, contours, buildings };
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

    /** Tears down the map, its tile session (refresh timer + archive),
     *  3D buildings, and any contour protocols. */
    override remove(): void {
        this.#buildingsHandle?.destroy();
        this.#buildingsHandle = null;
        this.#contourHandle?.destroy();
        this.#session.destroy();
        super.remove();
    }

    /**
     * Toggle **3D buildings** at runtime. `true` (or an options object)
     * enables them where coverage exists, once the map is tilted; `false`
     * removes them. Free within the map session. Returns `this`.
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
     *  actually show it: tilted, at street zoom, inside a covered country.
     *  From straight above roof shapes hardly show, and they are most of the
     *  data a map loads. Cheap enough to run on every moveend, which also
     *  fires after tilting. */
    #maybeStartBuildings = (): void => {
        if (this.#buildingsHandle || this.#buildingsStarting || this.#buildings === false) return;
        if ((this as unknown as { _removed?: boolean })._removed === true) return;
        if (this.getPitch() === 0 || this.getZoom() < BUILDINGS_MIN_ZOOM - 1) return;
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
     * constructor does: the label language, hillshade and contour lines of Outdoor and 3D buildings come
     * along, and markers and the camera stay (the 3D map's `setStyle('dark')` does the same). Add your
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
            // A style switch drops the old style's layers, and with them the buildings layer: its handle
            // goes too, and comes back on the new style below.
            const switching = basemapSet.has(this);
            if (switching) {
                this.#buildingsHandle?.destroy();
                this.#buildingsHandle = null;
            }
            basemapSet.add(this);
            super.setStyle(resolved, { diff: false });
            oldContours?.destroy();
            // A map that opens already inside coverage never fires a
            // moveend — evaluate the buildings gate once the style settles.
            this.once('idle', () => this.#maybeStartBuildings());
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
