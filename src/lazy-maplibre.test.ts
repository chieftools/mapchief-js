import { fileURLToPath } from 'node:url';
import { build, type Rollup } from 'vite';
import { expect, test } from 'vitest';

const src = (file: string) => fileURLToPath(new URL(file, import.meta.url));

// What a site's bundler makes of this package (src here is what dist is there, side-effect free as package.json says).
async function chunks(code: string): Promise<Rollup.OutputChunk[]> {
    const out = (await build({
        configFile: false,
        logLevel: 'silent',
        build: { write: false, minify: false, rollupOptions: { input: 'app', external: ['@chieftools/mapchief-engine'] } },
        plugins: [
            {
                name: 'app',
                resolveId: (id) => (id === 'app' ? '\0app' : null),
                load: (id) => (id === '\0app' ? code : null),
                transform: (_code, id) => (id.startsWith(src('.')) ? { moduleSideEffects: false } : null),
            },
        ],
    })) as Rollup.RollupOutput;
    return out.output.filter((o) => o.type === 'chunk');
}

/** The names of the packages in the chunks the page loads before any `import()` runs. */
function firstLoad(all: Rollup.OutputChunk[]): string[] {
    const seen = new Set<string>();
    const visit = (name: string) => {
        if (seen.has(name)) return;
        seen.add(name);
        all.find((c) => c.fileName === name)?.imports.forEach(visit);
    };
    all.filter((c) => c.isEntry).forEach((c) => visit(c.fileName));
    return all.filter((c) => seen.has(c.fileName)).flatMap((c) => c.moduleIds);
}

test('MapLibre loads only when the fallback is needed', async () => {
    const all = await chunks(`
        import { createMap, MapStyle } from '${src('./gl.ts')}';
        import { config, MapStyle as Same } from '${src('./index.ts')}';
        config.apiKey = 'rw_test'; globalThis.go = () => createMap({ container: 'map', style: MapStyle.DARK ?? Same.DARK });
    `);
    const has = (ids: string[], name: string) => ids.some((id) => id.includes(`node_modules/${name}/`));

    expect(has(all.flatMap((c) => c.moduleIds), 'maplibre-gl')).toBe(true);
    expect(has(firstLoad(all), 'maplibre-gl')).toBe(false);
    expect(has(firstLoad(all), 'pmtiles')).toBe(false);
});
