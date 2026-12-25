/**
 * What this package tells the Map Chief API about itself: its own version and what draws the map. The API counts it
 * per account and day, without an address, a session or anything else about the visitor.
 */

/** The version of this package (the one in package.json). */
export const SDK_VERSION = '0.10.0';

/** The `client` parameter: `mapchief-js/0.10.0`, for a map followed by its renderer: `,maplibre/5.24.2`. */
export function clientName(renderer?: 'engine' | 'maplibre', version?: string): string {
    const sdk = `mapchief-js/${SDK_VERSION}`;
    if (!renderer) return sdk;
    // An engine from `engineUrl` may have no version, or not a real one.
    return `${sdk},${renderer}${version && /^\d+\.\d+\.\d+/.test(version) ? `/${version}` : ''}`;
}
