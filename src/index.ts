/**
 * `@chieftools/mapchief` — maps, geocoding, and routing for the open web.
 *
 * This is the browser entry point: it includes the `Map` renderer (which
 * bundles MapLibre + pmtiles). For Node or any headless/backend use, import
 * the light REST client instead:
 *
 *   ```ts
 *   import { createClient } from "@chieftools/mapchief/client";
 *   ```
 *
 * which pulls in no map library.
 */

// Browser map renderer.
export { Map, type MapChiefMapOptions, type RijwindMapOptions } from './map.js';
export { MapStyle, type MapStyleValue, type StyleInput } from './style.js';
export type { TrafficOptions, TrafficHandle, TrafficAccess } from './traffic.js';
// Type-only (erased at build time): the buildings *renderer* stays a lazy
// chunk that `Map` imports on demand, or a subpath (`@chieftools/mapchief/buildings`).
export type { BuildingsOptions, BuildingsHandle, BuildingsAccess } from './buildings.js';

// Shared config (apiKey, baseUrl, fetch).
export { config, type MapChiefConfig, type RijwindConfig } from './config.js';

// REST surface + generated types (also available standalone via /client).
export * from './client.js';
