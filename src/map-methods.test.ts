import { expect, test } from 'vitest';

import { Map } from './map.js';

// Customers call these. Taking one out is a breaking change, so it has to be a choice.
test('the standard map has every method of its own', () => {
    const documented = ['setLanguage', 'getLanguage', 'setBuildings', 'setTerrain3D', 'setStyle', 'remove'];

    expect(Object.getOwnPropertyNames(Map.prototype)).toEqual(expect.arrayContaining(documented));
});
