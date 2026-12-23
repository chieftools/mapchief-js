/**
 * Countries with 3D-building coverage and their bounding boxes
 * (`[west, south, east, north]`, WGS84).
 *
 * Deliberately a tiny standalone module: `Map` imports it to decide whether
 * the current viewport can show 3D buildings at all *before* lazy-loading
 * the heavy rendering module (`./buildings`, which pulls in three.js). Keep
 * it dependency-free.
 *
 * The boxes come from the coverage list on every tile-token response
 * (`buildings.coverage`), which the map session feeds into
 * `registerBuildingsCoverage` — so a newly covered country works without an
 * SDK release. `BUILDINGS_COVERAGE` is only the built-in fallback for a token
 * response without that field.
 */
export type CoverageBox = [number, number, number, number];

/** Fallback when the token response has no `buildings.coverage`. */
export const BUILDINGS_COVERAGE: Record<string, CoverageBox> = {
    NL: [3.2, 50.7, 7.3, 53.6],
};

/** Boxes learned from token responses, on top of the fallback. */
const registered: Record<string, CoverageBox> = {};

/** Record the `buildings.coverage` boxes of a token response. Idempotent;
 *  malformed entries are ignored. */
export function registerBuildingsCoverage(coverage: Record<string, unknown> | null | undefined): void {
    if (!coverage) return;
    for (const [cc, box] of Object.entries(coverage)) {
        if (
            Array.isArray(box) &&
            box.length === 4 &&
            box.every((v) => typeof v === 'number' && Number.isFinite(v))
        ) {
            registered[cc.toUpperCase()] = box as CoverageBox;
        }
    }
}

/** Every known country box: token-provided boxes override the fallback. */
export function buildingsCoverage(): Record<string, CoverageBox> {
    return { ...BUILDINGS_COVERAGE, ...registered };
}

/** Minimum zoom at which 3D buildings are shown (and fetched). */
export const BUILDINGS_MIN_ZOOM = 14;

/** True when `bounds` (as `[w, s, e, n]`) intersects any covered country. */
export function intersectsBuildingsCoverage(bounds: CoverageBox, countries?: string[]): boolean {
    const [w, s, e, n] = bounds;
    for (const [cc, [cw, cs, ce, cn]] of Object.entries(buildingsCoverage())) {
        if (countries && !countries.includes(cc)) continue;
        if (w <= ce && e >= cw && s <= cn && n >= cs) return true;
    }
    return false;
}
