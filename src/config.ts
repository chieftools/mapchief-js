/**
 * Global SDK configuration.
 *
 * Set your key once and every `Map`, `createClient`, and tile session picks
 * it up:
 *
 * ```ts
 * import { config } from "@chieftools/mapchief";
 * config.apiKey = "rw_live_…";
 * ```
 *
 * Per-call options (e.g. `new Map({ apiKey })` or `createClient({ apiKey })`)
 * override whatever is set here.
 */
import type { MapLanguage } from './language.js';

export type MapChiefConfig = {
    /** Plaintext API key — `rw_live_…` or `rw_test_…`. */
    apiKey: string;
    /** API base URL. Defaults to production. Point at a local instance in dev. */
    baseUrl: string;
    /** Custom fetch implementation. Defaults to the global `fetch`. */
    fetch?: typeof fetch;
    /** Default map label language: a code like `'en'` (the default) shows that
     *  language with a local fallback; `'local'` shows native names. */
    language?: MapLanguage;
    /** Keep the visitor's map session in the tab's session storage, so a reload or the next page is not billed as
     *  a new session (default). `false` stores nothing in the browser: every page load is a new session. */
    keepSession?: boolean;
};

export const config: MapChiefConfig = {
    apiKey: '',
    baseUrl: 'https://api.rijwind.com',
};

// The names these types had in `@rijwind/sdk`, so code that moves over only changes its imports.
/** @deprecated Use `MapChiefConfig`. */
export type RijwindConfig = MapChiefConfig;
