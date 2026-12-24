/**
 * The visitor's map session, and keeping its token fresh. Kept free of maplibre-gl so it can be tested as it is.
 *
 * A map session is billed once per 24 hours for the visitor who opened it. So every map a visitor opens in a tab
 * names the same session, also after a reload or on the next page. The id is random, says nothing about the
 * visitor, and lives in the tab's session storage: the browser drops it when the tab closes.
 */
import { config } from './config.js';
import { withParam } from './token.js';

const STORAGE_KEY = 'mapchief:session';
/** What the token endpoint accepts as an id. */
const VALID_ID = /^[A-Za-z0-9_-]{16,128}$/;

let pageSession: string | null = null;

/** The id every map in this tab names. Without session storage (blocked, or `config.keepSession` is off) it lasts
 *  as long as the page; outside a browser every call is a new session. */
export function visitorSession(): string {
    if (typeof window === 'undefined') return crypto.randomUUID();
    if (config.keepSession === false) return (pageSession ??= crypto.randomUUID());
    try {
        const kept = window.sessionStorage.getItem(STORAGE_KEY);
        if (kept && VALID_ID.test(kept)) return (pageSession = kept);
        pageSession ??= crypto.randomUUID();
        window.sessionStorage.setItem(STORAGE_KEY, pageSession);
    } catch {
        // Session storage is blocked (a sandboxed iframe, the visitor's settings).
    }
    return (pageSession ??= crypto.randomUUID());
}

/** A token endpoint with the visitor's session on it. One that already names a session keeps it. */
export function withSession(url: string): string {
    return /[?&]session=/.test(url) ? url : withParam(url, 'session', visitorSession());
}

/** Refresh at 80% of the token's lifetime, but never sooner than this after the last one. */
const MIN_REFRESH_MS = 15_000;
/** How long to wait after a failed request: the token in hand works until it expires. */
const RETRY_MS = 30_000;

export type TokenKeeper = {
    /** Resolves once there is a token that can be used. Rejects when there never was one. */
    ready: () => Promise<void>;
    stop: () => void;
};

/**
 * Fetches a token on the first `ready()` and keeps it fresh from then on. In a hidden tab it waits: the next token
 * comes when the visitor returns, or when the map asks for tiles.
 *
 * @param load fetches a token, applies it, and returns when it expires (unix seconds, null: never)
 */
export function keepToken(load: () => Promise<number | null>): TokenKeeper {
    let loaded = false;
    let stopped = false;
    let lastLoad = 0;
    let expires = Infinity;
    /** When the next token is due, and the earliest moment to ask again after a failure. */
    let due = Infinity;
    let retryAt = 0;
    let failure: unknown;
    let pending: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

    function schedule(at: number): void {
        due = at;
        clearTimeout(timer);
        if (stopped || at === Infinity) return;
        // (In steps of an hour at most: browsers can't wait longer than 24 days.)
        timer = setTimeout(refreshIfDue, Math.min(3_600_000, Math.max(0, at - Date.now())));
    }

    function refreshIfDue(): void {
        if (stopped || !loaded || hidden()) return;
        if (Date.now() < due) return schedule(due);
        refresh().catch((err) => {
            if (!stopped) console.error('mapchief: tile token refresh failed', err);
        });
    }

    function refresh(): Promise<void> {
        pending ??= load()
            .then(
                (expiresAt) => {
                    loaded = true;
                    lastLoad = Date.now();
                    expires = expiresAt === null ? Infinity : expiresAt * 1000;
                    schedule(lastLoad + Math.max(MIN_REFRESH_MS, (expires - lastLoad) * 0.8));
                },
                (err) => {
                    failure = err;
                    retryAt = Date.now() + RETRY_MS;
                    if (loaded) schedule(retryAt);
                    throw err;
                },
            )
            .finally(() => {
                pending = null;
            });
        return pending;
    }

    async function ready(): Promise<void> {
        const now = Date.now();
        if (!loaded) {
            if (!pending && now < retryAt) throw failure;
            return refresh();
        }
        // The tab was hidden or the computer slept: the token died meanwhile. (Not right after a new one: then it is
        // this device's clock that is wrong.)
        if (now >= expires && now >= retryAt && now >= lastLoad + MIN_REFRESH_MS) await refresh().catch(() => undefined);
    }

    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshIfDue);

    return {
        ready,
        stop: () => {
            stopped = true;
            clearTimeout(timer);
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshIfDue);
        },
    };
}
