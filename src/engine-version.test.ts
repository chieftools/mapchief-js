import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { RWGL_VERSION } from './gl.js';

test('RWGL_VERSION is the engine version package.json pins', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.dependencies['@chieftools/mapchief-engine']).toBe(RWGL_VERSION);
});
