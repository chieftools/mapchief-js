/**
 * Live traffic layer — congestion-coloured roads + incident overlay.
 *
 * The layer is split CDN-side in two (so it stays cheap and fast):
 *   - a static geometry tileset (PMTiles) with a stable `segment_id` per
 *     road segment, loaded once per session, and
 *   - a small per-country live-state file, polled every ~60 s and joined
 *     client-side onto the geometry via MapLibre `setFeatureState` — no
 *     restyle, no tile refresh, just a repaint.
 * Incidents/roadworks are a plain GeoJSON overlay with the same
 * timestamped-file + `latest.json` pointer scheme.
 *
 * Access rides the tile session: `/tiles/v1/token?traffic=…` returns a
 * `traffic` block (CDN base URL + a directory-scoped signed query) and adds
 * one unit to the session. `attachTraffic` reads that block through an
 * accessor so background token refreshes are picked up automatically.
 */
import type {
    Map as MaplibreMap,
    GeoJSONSource,
    LayerSpecification,
    FilterSpecification,
    ExpressionSpecification,
} from 'maplibre-gl';
import { FetchSource, PMTiles, Protocol, type RangeResponse, type Source } from 'pmtiles';

/** The `traffic` block of the tile-token response. */
export type TrafficAccess = {
    baseUrl: string;
    /** Signed query string valid for every traffic artifact. */
    query: string;
    expiresAt?: number;
    countries: string[];
};

export type TrafficOptions = {
    /** Congestion-coloured roads. Default `true`. */
    flow?: boolean;
    /** Incident/roadwork overlay. Default `true`. */
    incidents?: boolean;
    /** ISO country codes to show. Default: every country in the grant. */
    countries?: string[];
    /** Live-state poll interval in ms. Default 60 000 (the data itself
     *  updates about once a minute — polling faster only re-reads caches). */
    pollIntervalMs?: number;
};

export type TrafficHandle = {
    /** Stop polling, drop layers/sources, unregister archives. Idempotent. */
    destroy: () => void;
};

/** Congestion palette, indexed by the state-file level (0=free … 3=jam). */
const LEVEL_COLORS = ['#22c55e', '#eab308', '#f97316', '#dc2626'];
/** Sideways shift of the flow lines (px), 0.75 × their width: right of the direction of travel. Same in the engine. */
const FLOW_OFFSET = ['interpolate', ['linear'], ['zoom'], 5, 0.75, 9, 1.5, 13, 3] as ExpressionSpecification;

const MIN_POLL_MS = 15_000;
const MAX_BACKOFF_MS = 5 * 60_000;

/** Required data attributions, keyed by country. Licences (e.g. the German
 *  GeoNutzV) require visible credit in this exact shape — do not trim. */
const ATTRIBUTION: Record<string, string> = {
    NL: 'Verkeersdata © NDW',
    DE: 'Datenquelle: Die Autobahn GmbH des Bundes, verändert',
};

type AttachOptions = {
    /** Latest signed access block — re-read on every fetch so background
     *  token refreshes flow through. */
    access: () => TrafficAccess | null;
    /** Forces the session's first token fetch (which carries the grant). */
    ensureAccess: () => Promise<void>;
    protocol: Protocol;
    /** Unique per-map suffix for archive keys / layer ids. */
    instanceId: string;
    options: TrafficOptions;
    fetchImpl: typeof fetch;
};

type StateFile = {
    schema: number;
    country: string;
    data_time?: string | null;
    segments: Record<string, [number | null, number | null, number | null]>;
};

export function attachTraffic(map: MaplibreMap, attach: AttachOptions): TrafficHandle {
    const { protocol, instanceId, fetchImpl } = attach;
    const flow = attach.options.flow ?? true;
    const incidents = attach.options.incidents ?? true;
    const pollMs = Math.max(MIN_POLL_MS, attach.options.pollIntervalMs ?? 60_000);

    let destroyed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const archiveKeys: string[] = [];
    const layerIds: string[] = [];
    const sourceIds: string[] = [];
    /** Last seen state filename per country — skip no-op updates. */
    const lastState: Record<string, string> = {};
    const lastIncidents: Record<string, string> = {};
    /** Last applied level per segment per country, so a poll only touches the
     *  segments whose level changed instead of wiping every feature-state. */
    const prevLevels: Record<string, Record<string, number>> = {};

    const artifactUrl = (path: string): string => {
        const access = attach.access();
        if (!access) throw new Error('mapchief: traffic access not granted yet');
        return `${access.baseUrl.replace(/\/$/, '')}/${path}?${access.query}`;
    };

    const countries = (): string[] => {
        const granted = attach.access()?.countries ?? [];
        const wanted = attach.options.countries?.map((c) => c.toUpperCase());
        return wanted ? granted.filter((c) => wanted.includes(c)) : granted;
    };

    async function fetchJson<T>(path: string): Promise<T> {
        const res = await fetchImpl(artifactUrl(path));
        if (!res.ok) throw new Error(`traffic artifact ${path} returned ${res.status}`);
        return (await res.json()) as T;
    }

    /** Register the geometry PMTiles for one country; the inner URL resolves
     *  lazily via the `latest.json` pointer on the first byte request. */
    function registerGeometry(cc: string): string {
        const archiveKey = `rijwind-traffic-${cc.toLowerCase()}-${instanceId}`;
        let inner: FetchSource | null = null;
        let resolving: Promise<void> | null = null;

        const source: Source = {
            getKey: () => archiveKey,
            getBytes: async (
                offset: number,
                length: number,
                signal?: AbortSignal,
                etag?: string,
            ): Promise<RangeResponse> => {
                await attach.ensureAccess();
                if (!inner) {
                    resolving ??= (async () => {
                        const latest = await fetchJson<{ latest: string }>(
                            `geometry/${cc}/latest.json`,
                        );
                        inner = new FetchSource(artifactUrl(`geometry/${cc}/${latest.latest}`));
                    })();
                    await resolving;
                }
                return inner!.getBytes(offset, length, signal, etag);
            },
        };
        protocol.add(new PMTiles(source));
        archiveKeys.push(archiveKey);
        return archiveKey;
    }

    function addFlowLayers(cc: string, archiveKey: string): void {
        const sourceId = `rijwind-traffic-${cc.toLowerCase()}`;
        map.addSource(sourceId, {
            type: 'vector',
            url: `pmtiles://${archiveKey}`,
            // Feature-state joins key on the string `segment_id` property.
            promoteId: 'segment_id',
            attribution: ATTRIBUTION[cc] ?? '',
        });
        sourceIds.push(sourceId);

        const layer: LayerSpecification = {
            id: `rijwind-traffic-flow-${cc.toLowerCase()}`,
            type: 'line',
            source: sourceId,
            'source-layer': 'traffic',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
                'line-color': [
                    'match',
                    ['coalesce', ['feature-state', 'level'], -1],
                    0,
                    LEVEL_COLORS[0],
                    1,
                    LEVEL_COLORS[1],
                    2,
                    LEVEL_COLORS[2],
                    3,
                    LEVEL_COLORS[3],
                    'rgba(0,0,0,0)', // unknown → invisible, roads stay basemap-styled
                ],
                'line-width': ['interpolate', ['linear'], ['zoom'], 5, 1, 9, 2, 13, 4],
                // Each segment runs in its direction of travel: shifted right, the two carriageways of a motorway
                // lie side by side instead of on top of each other (they are ~30 m apart, under a pixel below z13).
                'line-offset': FLOW_OFFSET,
                'line-opacity': 0.9,
            },
        };
        map.addLayer(layer, firstSymbolLayerId(map));
        layerIds.push(layer.id);
    }

    function addIncidentLayers(cc: string): void {
        const sourceId = `rijwind-traffic-incidents-${cc.toLowerCase()}`;
        map.addSource(sourceId, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
            attribution: flow ? '' : (ATTRIBUTION[cc] ?? ''),
        });
        sourceIds.push(sourceId);

        // Line events (closures / roadworks along a stretch) as a dashed
        // overlay; point events as small markers. Type-specific styling and
        // popups are the app's job — the feature `properties` are stable and
        // documented:
        //   type      — coarse category: incident | roadwork | closure |
        //               restriction | shoulder
        //   subtype   — finer label, e.g. accident | breakdown | stationary |
        //               slow | lane_closure | carriageway_closure | lane_shift |
        //               shoulder_open | speed_restriction | rerouting | roadworks
        //   road      — road number (e.g. "A4"), when known
        //   comment   — human description
        //   delay_min — delay in minutes (integer), when reported
        //   length_km — affected stretch length in km (LineString events)
        //   lanes_closed / lanes_open — lane counts, when reported
        //   direction — "both" for bi-directional events (else absent)
        //   severity  — "low" | "medium" | "high", when reported
        //   start / end — ISO-8601 validity times
        // `shoulder` events are an open hard shoulder (extra capacity, not a
        // hindrance) — excluded from the default layers below; read them off the
        // GeoJSON source directly if you want to surface them.
        const notShoulder: FilterSpecification = ['!=', ['get', 'type'], 'shoulder'];
        const lineLayer: LayerSpecification = {
            id: `rijwind-traffic-incident-lines-${cc.toLowerCase()}`,
            type: 'line',
            source: sourceId,
            filter: ['all', ['==', ['geometry-type'], 'LineString'], notShoulder],
            layout: { 'line-cap': 'round' },
            paint: {
                // One colour per type, matching the point layer (incident red,
                // restriction/other blue) so a stretch and a dot read the same.
                'line-color': [
                    'match',
                    ['get', 'type'],
                    'closure',
                    '#dc2626',
                    'roadwork',
                    '#f59e0b',
                    'incident',
                    '#ef4444',
                    '#818cf8',
                ],
                'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 12, 3.5],
                'line-dasharray': [2, 1.5],
                'line-opacity': 0.85,
            },
        };
        const pointLayer: LayerSpecification = {
            id: `rijwind-traffic-incident-points-${cc.toLowerCase()}`,
            type: 'circle',
            source: sourceId,
            filter: ['all', ['==', ['geometry-type'], 'Point'], notShoulder],
            paint: {
                'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 2.5, 12, 5],
                'circle-color': [
                    'match',
                    ['get', 'type'],
                    'closure',
                    '#dc2626',
                    'roadwork',
                    '#f59e0b',
                    'incident',
                    '#ef4444',
                    '#818cf8',
                ],
                'circle-stroke-width': 1.2,
                'circle-stroke-color': '#ffffff',
            },
        };
        map.addLayer(lineLayer);
        map.addLayer(pointLayer);
        layerIds.push(lineLayer.id, pointLayer.id);
    }

    async function pollCountry(cc: string): Promise<void> {
        if (flow) {
            const latest = await fetchJson<{ latest: string }>(`state/${cc}/latest.json`);
            if (latest.latest !== lastState[cc]) {
                const state = await fetchJson<StateFile>(`state/${cc}/${latest.latest}`);
                if (destroyed) return;
                const sourceId = `rijwind-traffic-${cc.toLowerCase()}`;
                // Only touch segments whose level changed, rather than wiping and
                // rebuilding every feature-state each poll — the full wipe made
                // the layer flicker on each refresh. `speed` (not used by the
                // paint, exposed for customer expressions) rides along on a
                // level change; it may lag a poll for otherwise-unchanged segments.
                const prev = (prevLevels[cc] ??= {});
                const nextIds = new Set<string>();
                for (const [id, [speed, , level]] of Object.entries(state.segments)) {
                    nextIds.add(id);
                    const lvl = level ?? -1;
                    if (prev[id] !== lvl) {
                        map.setFeatureState(
                            { source: sourceId, sourceLayer: 'traffic', id },
                            { level: lvl, speed },
                        );
                        prev[id] = lvl;
                    }
                }
                for (const id of Object.keys(prev)) {
                    if (!nextIds.has(id)) {
                        map.setFeatureState(
                            { source: sourceId, sourceLayer: 'traffic', id },
                            { level: -1 },
                        );
                        delete prev[id];
                    }
                }
                lastState[cc] = latest.latest;
            }
        }
        if (incidents) {
            const latest = await fetchJson<{ latest: string }>(`events/${cc}/latest.json`);
            if (latest.latest !== lastIncidents[cc]) {
                const fc = await fetchJson<GeoJSON.FeatureCollection>(
                    `events/${cc}/${latest.latest}`,
                );
                if (destroyed) return;
                const src = map.getSource(
                    `rijwind-traffic-incidents-${cc.toLowerCase()}`,
                ) as GeoJSONSource | undefined;
                src?.setData(fc);
                lastIncidents[cc] = latest.latest;
            }
        }
    }

    async function poll(): Promise<void> {
        if (destroyed) return;
        try {
            await attach.ensureAccess();
            await Promise.all(countries().map((cc) => pollCountry(cc)));
            failures = 0;
        } catch (err) {
            failures += 1;
            console.error('mapchief: traffic poll failed', err);
        }
        schedule();
    }

    function schedule(): void {
        if (destroyed) return;
        if (timer) clearTimeout(timer);
        // Exponential backoff on failures, and no polling while the tab is
        // hidden — visibilitychange resumes immediately.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const delay = failures > 0 ? Math.min(pollMs * 2 ** failures, MAX_BACKOFF_MS) : pollMs;
        timer = setTimeout(() => void poll(), delay);
    }

    const onVisibility = (): void => {
        if (destroyed) return;
        if (document.visibilityState === 'visible') void poll();
        else if (timer) clearTimeout(timer);
    };
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
    }

    // Layers + first poll once the access grant is in (the first token fetch
    // may still be in flight when traffic is enabled at construction time).
    void (async () => {
        try {
            await attach.ensureAccess();
            if (destroyed) return;
            for (const cc of countries()) {
                if (flow) addFlowLayers(cc, registerGeometry(cc));
                if (incidents) addIncidentLayers(cc);
            }
            await poll();
        } catch (err) {
            console.error('mapchief: failed to enable traffic layer', err);
        }
    })();

    return {
        destroy: () => {
            if (destroyed) return;
            destroyed = true;
            if (timer) clearTimeout(timer);
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', onVisibility);
            }
            for (const id of layerIds) {
                if (map.getLayer(id)) map.removeLayer(id);
            }
            for (const id of sourceIds) {
                if (map.getSource(id)) map.removeSource(id);
            }
            for (const key of archiveKeys) {
                protocol.tiles.delete(key);
            }
        },
    };
}

/** Traffic flow renders under the basemap's labels (and above its roads). */
function firstSymbolLayerId(map: MaplibreMap): string | undefined {
    try {
        return map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
    } catch {
        return undefined;
    }
}
