import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeIndexedPng } from '@edgewarn/web-utils/nexrad';

// Small palette PNGs written with Python's zlib: 6 × 5 at 8 bits with one row per filter type (none, sub,
// up, average, Paeth), and 5 × 2 at 4 bits (rows with no filter and the up filter).
const png = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/nexrad/${name}`, import.meta.url)));

test('reads 8-bit palette indices through every filter type', async () => {
    const img = await decodeIndexedPng(png('palette-8bit-filters.png'));
    assert.deepEqual([img.width, img.height, img.palette.length], [6, 5, 768]);
    assert.deepEqual(
        [...img.indices],
        [0, 1, 2, 65, 200, 255, 3, 3, 130, 131, 132, 1, 255, 0, 0, 7, 8, 9, 10, 20, 30, 40, 50, 60, 5, 4, 3, 2, 1, 0],
    );
});

test('reads packed 4-bit indices', async () => {
    const img = await decodeIndexedPng(png('palette-4bit.png'));
    assert.deepEqual([img.width, img.height], [5, 2]);
    assert.deepEqual([...img.indices], [1, 2, 3, 4, 5, 15, 0, 7, 8, 9]);
});

test('refuses what is not a palette PNG', async () => {
    await assert.rejects(decodeIndexedPng(new Uint8Array(20)), /Not a PNG/);
    const bytes = png('palette-4bit.png');
    await assert.rejects(decodeIndexedPng(bytes.subarray(0, 40)), /Truncated/);
    const rgb = bytes.slice();
    rgb[25] = 2; // colour type in IHDR: RGB
    await assert.rejects(decodeIndexedPng(rgb), /colour type 2/);
});
