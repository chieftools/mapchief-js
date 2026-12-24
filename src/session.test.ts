import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const START = new Date('2026-12-24T12:00:00Z');
const LIFE = 300; // seconds, as the API's tokens

/** A browser tab as far as the session code sees it. A page load is a fresh import of the module. */
function openTab(storage: Pick<Storage, 'getItem' | 'setItem'> = memoryStorage()) {
    const listeners = new Set<() => void>();
    const doc = {
        visibilityState: 'visible',
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { sessionStorage: storage });
    return {
        listeners,
        show: (visible: boolean) => {
            doc.visibilityState = visible ? 'visible' : 'hidden';
            for (const fn of listeners) fn();
        },
        loadPage: async () => {
            vi.resetModules();
            return { ...(await import('./session.js')), ...(await import('./config.js')) };
        },
    };
}

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { items: Map<string, string> } {
    const items = new Map<string, string>();
    return { items, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
}

const nowS = () => Date.now() / 1000;

beforeEach(() => {
    vi.useFakeTimers({ now: START });
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the visitor’s session', () => {
    test('is the same for every map, also on the next page', async () => {
        const tab = openTab();
        const first = await tab.loadPage();
        const id = first.visitorSession();
        expect(id).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
        expect(first.visitorSession()).toBe(id);
        expect((await tab.loadPage()).visitorSession()).toBe(id);
    });

    test('is another one in another tab', async () => {
        const a = (await openTab().loadPage()).visitorSession();
        const b = (await openTab().loadPage()).visitorSession();
        expect(a).not.toBe(b);
    });

    test('something else under the key is replaced', async () => {
        const storage = memoryStorage();
        storage.setItem('mapchief:session', 'a:b');
        const id = (await openTab(storage).loadPage()).visitorSession();
        expect(id).not.toBe('a:b');
        expect(storage.items.get('mapchief:session')).toBe(id);
    });

    test('lasts as long as the page when storage is blocked', async () => {
        const blocked = () => {
            throw new Error('SecurityError');
        };
        const tab = openTab({ getItem: blocked, setItem: blocked });
        const page = await tab.loadPage();
        expect(page.visitorSession()).toBe(page.visitorSession());
    });

    test('stores nothing with keepSession off', async () => {
        const storage = memoryStorage();
        const tab = openTab(storage);
        const page = await tab.loadPage();
        page.config.keepSession = false;
        const id = page.visitorSession();
        expect(page.visitorSession()).toBe(id);
        expect(storage.items.size).toBe(0);
        expect((await tab.loadPage()).visitorSession()).not.toBe(id);
    });

    test('is not shared outside a browser', async () => {
        const { visitorSession } = await import('./session.js');
        expect(visitorSession()).not.toBe(visitorSession());
    });

    test('goes on the token endpoint, unless that names one already', async () => {
        const page = await openTab().loadPage();
        expect(page.withSession('/t?signature=x')).toBe(`/t?signature=x&session=${page.visitorSession()}`);
        expect(page.withSession('/t?session=mine')).toBe('/t?session=mine');
    });
});

describe('keeping the token fresh', () => {
    async function keeper(load = vi.fn(async (): Promise<number | null> => nowS() + LIFE)) {
        const tab = openTab();
        const { keepToken } = await tab.loadPage();
        return { tab, load, token: keepToken(load) };
    }
    const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

    test('nothing is fetched until the map needs it, then once for all requests', async () => {
        const { load, token } = await keeper();
        await wait(1000);
        expect(load).not.toHaveBeenCalled();
        await Promise.all([token.ready(), token.ready(), token.ready()]);
        await token.ready();
        expect(load).toHaveBeenCalledTimes(1);
    });

    test('a visible tab gets a new one at 80% of its life', async () => {
        const { load, token } = await keeper();
        await token.ready();
        await wait(LIFE * 0.8 - 1);
        expect(load).toHaveBeenCalledTimes(1);
        await wait(2);
        expect(load).toHaveBeenCalledTimes(2);
        await wait(LIFE * 0.8);
        expect(load).toHaveBeenCalledTimes(3);
    });

    test('a hidden tab waits until the visitor returns', async () => {
        const { tab, load, token } = await keeper();
        await token.ready();
        tab.show(false);
        await wait(3600);
        expect(load).toHaveBeenCalledTimes(1);
        tab.show(true);
        expect(load).toHaveBeenCalledTimes(2);
        // Tiles asked for at that moment wait for the new token.
        await token.ready();
        expect(load).toHaveBeenCalledTimes(2);
        await wait(LIFE * 0.8);
        expect(load).toHaveBeenCalledTimes(3);
    });

    test('a short look at another tab fetches nothing', async () => {
        const { tab, load, token } = await keeper();
        await token.ready();
        tab.show(false);
        await wait(60);
        tab.show(true);
        await wait(1);
        expect(load).toHaveBeenCalledTimes(1);
        await wait(LIFE * 0.8 - 61);
        expect(load).toHaveBeenCalledTimes(2);
    });

    test('a hidden map that needs tiles gets a new token when the old one died', async () => {
        const { tab, load, token } = await keeper();
        await token.ready();
        tab.show(false);
        await wait(LIFE - 1);
        await token.ready();
        expect(load).toHaveBeenCalledTimes(1);
        await wait(2);
        await token.ready();
        expect(load).toHaveBeenCalledTimes(2);
    });

    test('a failed refresh is tried again after 30 seconds, and tiles keep the old token', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { load, token } = await keeper();
        await token.ready();
        load.mockRejectedValueOnce(new Error('offline'));
        await wait(LIFE * 0.8);
        expect(load).toHaveBeenCalledTimes(2);
        await expect(token.ready()).resolves.toBeUndefined();
        await wait(29);
        expect(load).toHaveBeenCalledTimes(2);
        await wait(1);
        expect(load).toHaveBeenCalledTimes(3);
    });

    test('a refused first token is not asked for again with every tile', async () => {
        const { load, token } = await keeper(vi.fn().mockRejectedValue(new Error('tiles-token returned 429')));
        await expect(token.ready()).rejects.toThrow('429');
        await expect(token.ready()).rejects.toThrow('429');
        expect(load).toHaveBeenCalledTimes(1);
        await wait(30);
        load.mockResolvedValue(nowS() + LIFE);
        await expect(token.ready()).resolves.toBeUndefined();
        expect(load).toHaveBeenCalledTimes(2);
    });

    test('a device clock that runs ahead does not fetch a token for every tile', async () => {
        const { load, token } = await keeper(vi.fn(async () => nowS() - 3600));
        for (let i = 0; i < 20; i++) await token.ready();
        expect(load).toHaveBeenCalledTimes(1);
        await wait(15);
        expect(load).toHaveBeenCalledTimes(2);
    });

    test('a token without an end is fetched once', async () => {
        const { load, token } = await keeper(vi.fn(async () => null));
        await token.ready();
        await wait(100_000);
        await token.ready();
        expect(load).toHaveBeenCalledTimes(1);
    });

    test('nothing is left after stop', async () => {
        const { tab, load, token } = await keeper();
        await token.ready();
        token.stop();
        await wait(3600);
        expect(tab.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(load).toHaveBeenCalledTimes(1);
    });
});
