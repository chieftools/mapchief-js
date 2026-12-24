import { describe, expect, test } from 'vitest';

import { decodeBuildingTile } from './building-tile.js';

/** Written by the engine's own encoder (`rwgl_bldg::encode`): a gable house of two parts, and a wall that stands
 *  higher up a hill, past the tile's edge. */
const TILE = Uint8Array.from(
    Buffer.from(
        '5257423101000e10e244fd29630309060004030001040002150000000300030100040200020000000000000301000d0000000000000000' +
            '01000001021100a006009f06a0069f061414b8c508c8011000ac02ab02ac02ac0200c304009b0e000d00000201020200010000010001' +
            '0cac02c8018104c201b406d8040000020201',
        'hex',
    ),
);

describe('building tiles', () => {
    const tile = decodeBuildingTile(TILE);
    const corner = (i: number) => Array.from(tile.vertices.subarray(i * 4, i * 4 + 4), (v) => Math.round(v * 100) / 100);

    test('knows its place', () => {
        expect(tile).toMatchObject({ z: 14, x: 8802, y: 5373, grid: 65536, ground: -1 });
        expect(tile.vertices).toHaveLength((6 + 3 + 4) * 4);
    });

    test('puts every building on its own foot, the lowest of all its parts', () => {
        // Heights are in steps of 2 cm. The house stands on -7 (its second part), the wall on 500.
        expect(corner(0)).toEqual([0, 0, 3.14, 0.86]);
        expect(corner(1)).toEqual([400, 150, 5.14, 0.86]);
        expect(corner(6)).toEqual([10, 10, 0, 0.86]);
        expect(corner(9)).toEqual([70000, -900, 0, 11]);
        expect(corner(12)).toEqual([70000, -900, 6, 11]);
    });

    test('numbers the triangles of all parts through', () => {
        expect([...tile.indices]).toEqual([0, 1, 2, 0, 3, 1, 3, 4, 1, 3, 5, 4, 6, 7, 8, 9, 10, 11, 9, 11, 12]);
    });

    test('refuses what it cannot read', () => {
        expect(() => decodeBuildingTile(new Uint8Array([1, 2, 3]))).toThrow('unknown format');
        const derived = TILE.slice();
        derived[5] = 1;
        expect(() => decodeBuildingTile(derived)).toThrow('without walls');
    });

    test('a tile that was cut off is an error, not a crash or half a city', () => {
        for (let length = 0; length < TILE.length; length++) {
            expect(() => decodeBuildingTile(TILE.slice(0, length))).toThrow();
        }
    });
});
