/**
 * Reads one tile of a compact building archive into arrays the GPU can take. The format is written by `rwgl-bldg` in
 * Map Chief's 3D engine (`crates/rwgl-bldg/src/format.rs`): corners on a whole-number grid, stored as streams of
 * variable-length numbers that say how far each value is from an earlier one. Free of the DOM, so it can be tested
 * as it is.
 */

export type BuildingTile = {
    z: number;
    x: number;
    y: number;
    /** Grid units per tile side. */
    grid: number;
    /** A low height among the buildings' feet (metres above sea level). */
    ground: number;
    /** Per corner: x and y in grid units from the tile's north-west corner (y runs south; buildings may reach past the
     *  tile), the height above the building's own foot, and that foot's height above `ground` (metres). */
    vertices: Float32Array;
    /** Three corners per triangle. */
    indices: Uint32Array;
};

/** Metres per height step. */
const Z_STEP = 0.02;

class Reader {
    #bytes: Uint8Array;
    #at: number;
    #end: number;

    constructor(bytes: Uint8Array, at = 0, end = bytes.length) {
        this.#bytes = bytes;
        this.#at = at;
        this.#end = end;
    }

    get left(): number {
        return this.#end - this.#at;
    }

    /** An unsigned number: seven bits per byte, the lowest first. */
    unsigned(): number {
        let value = 0;
        let scale = 1;
        for (;;) {
            if (this.#at >= this.#end || scale > 2 ** 42) throw new Error('building tile: damaged number');
            const byte = this.#bytes[this.#at++];
            value += (byte & 0x7f) * scale;
            if (byte < 0x80) return value;
            scale *= 128;
        }
    }

    /** A signed number: 0, -1, 1, -2, … */
    signed(): number {
        const v = this.unsigned();
        return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
    }

    /** The next stream: its length, then its bytes. */
    stream(): Reader {
        const length = this.unsigned();
        if (length > this.left) throw new Error('building tile: stream past the end');
        const stream = new Reader(this.#bytes, this.#at, this.#at + length);
        this.#at += length;
        return stream;
    }
}

export function decodeBuildingTile(bytes: Uint8Array): BuildingTile {
    if (bytes.length < 8 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'RWB1' || bytes[4] !== 1) {
        throw new Error('building tile: unknown format');
    }
    // (The format can also leave walls out, to be worked out from the roofs. No archive does.)
    if (bytes[5] !== 0) throw new Error('building tile: tiles without walls are not supported');
    const z = bytes[6];
    const grid = 2 ** bytes[7];
    const head = new Reader(bytes, 8);
    const x = head.unsigned();
    const y = head.unsigned();
    const ground = head.signed();
    const partCount = head.unsigned();
    const counts = head.stream();
    const corners = head.stream();
    const xyRefs = head.stream();
    const dx = head.stream();
    const dy = head.stream();
    const zRefs = head.stream();
    const dz = head.stream();
    head.stream(); // wall flags
    head.stream(); // wall ribbons
    const groups = head.stream();

    // Corners and triangles per part. Every part, corner reference and triangle corner takes at least one byte, which
    // bounds what a damaged tile can ask for.
    if (partCount > counts.left) throw new Error('building tile: too many parts');
    const partCorners = new Uint32Array(partCount);
    const partTriangles = new Uint32Array(partCount);
    let cornerTotal = 0;
    let triangleTotal = 0;
    for (let p = 0; p < partCount; p++) {
        cornerTotal += partCorners[p] = counts.unsigned();
        triangleTotal += partTriangles[p] = counts.unsigned() + counts.unsigned();
    }
    if (cornerTotal > xyRefs.left || triangleTotal * 3 > corners.left) throw new Error('building tile: too many corners');

    const vertices = new Float32Array(cornerTotal * 4);
    const heights = new Int32Array(cornerTotal);
    const indices = new Uint32Array(triangleTotal * 3);
    let vertex = 0;
    let index = 0;
    let lastX = 0;
    let lastY = 0;
    let lastZ = 0;
    let xs: number[] = [];
    let ys: number[] = [];
    let zs: number[] = [];

    // The parts of one building share a foot: their lowest corner.
    let partsLeft = 0;
    let foot = Infinity;
    let firstOfBuilding = 0;
    const closeBuilding = (): void => {
        for (let v = firstOfBuilding; v < vertex; v++) {
            vertices[v * 4 + 2] = (heights[v] - foot) * Z_STEP;
            vertices[v * 4 + 3] = (foot - ground) * Z_STEP;
        }
        firstOfBuilding = vertex;
        foot = Infinity;
    };

    for (let p = 0; p < partCount; p++) {
        while (partsLeft === 0) partsLeft = groups.left > 0 ? groups.unsigned() : 1;

        // A triangle's corner is the part's next new one (0), or one this far back.
        let seen = 0;
        for (let end = index + partTriangles[p] * 3; index < end; index++) {
            const back = corners.unsigned();
            if (back > seen) throw new Error('building tile: corner out of range');
            indices[index] = vertex + (back === 0 ? seen++ : seen - back);
        }
        if (seen > partCorners[p]) throw new Error('building tile: corner out of range');

        // A corner's place and height are new (0), or one the part had before, this far back.
        xs = [];
        ys = [];
        zs = [];
        for (let end = vertex + partCorners[p]; vertex < end; vertex++) {
            const at = xs.length - xyRefs.unsigned();
            if (at === xs.length) {
                xs.push((lastX += dx.signed()));
                ys.push((lastY += dy.signed()));
            }
            const zAt = zs.length - zRefs.unsigned();
            if (zAt === zs.length) zs.push((lastZ += dz.signed()));
            if (at < 0 || zAt < 0) throw new Error('building tile: reference out of range');
            vertices[vertex * 4] = xs[at];
            vertices[vertex * 4 + 1] = ys[at];
            heights[vertex] = zs[zAt];
            if (zs[zAt] < foot) foot = zs[zAt];
        }

        if (--partsLeft === 0) closeBuilding();
    }
    closeBuilding();

    return { z, x, y, grid, ground: ground * Z_STEP, vertices, indices };
}
