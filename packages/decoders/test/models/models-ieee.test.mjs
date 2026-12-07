import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromHalf, decodeGrib2ToLevels, readGrib2Grid, registerPacking, IEEE_TEMPLATE, decodeIeeeField } from '../../dist/grib2/index.js';
import { geometGrib } from '../fixtures/models/geomet-grib-builder.mjs';

registerPacking(IEEE_TEMPLATE, decodeIeeeField);

/** ECCC GeoMet's RDPS 2 m dew point, 12 UTC 2026-12-07, asked for at 24 x 16 cells (`SCALESIZE`): 32-bit IEEE, shape 5. */
const REAL = new Uint8Array(readFileSync(new URL('../fixtures/models/geomet/rdps-dpt2m-scaled.grib2', import.meta.url)));
const REF_MS = Date.UTC(2026, 11, 7, 12);

/** The 32-bit floats of section 7, read independently of the decoder. */
function section7Floats(msg) {
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    for (let p = 16; ; p += view.getUint32(p)) {
        if (msg[p + 4] === 7) return Array.from({ length: (view.getUint32(p) - 5) / 4 }, (_, i) => view.getFloat32(p + 5 + i * 4));
    }
}

test('a real GeoMet message: regular lat/lon on the WGS 84 ellipsoid, IEEE values decoded as stored', () => {
    const grid = readGrib2Grid(REAL);
    assert.deepEqual([grid.projection, grid.nx, grid.ny, grid.scanMode, grid.radiusM], ['latlon', 24, 16, 0x40, 6371008.8]);
    assert.ok(Math.abs(grid.lat1 + 0.892955) < 1e-9, 'sign-magnitude latitude');
    const { levels } = decodeGrib2ToLevels(REAL, { levels: [0], factors: [1], transform: { offset: -273.15 } });
    const floats = section7Floats(REAL);
    assert.equal(levels[0].data.length, floats.length);
    for (let i = 0; i < floats.length; i++) {
        const want = floats[i] - 273.15;
        assert.ok(Math.abs(fromHalf(levels[0].data[i]) - want) <= Math.abs(want) * 1e-3 + 1e-2, `point ${i}`);
    }
});

test('64-bit values, a bitmap and coarse levels', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8];
    const msg = geometGrib({ nx: 4, ny: 2, lat1: -1, lon1: 350, dlat: 1, dlon: 1, refMs: REF_MS, values, bitmap: [1, 1, 0, 1, 1, 1, 1, 1], precision: 2 });
    const { levels } = decodeGrib2ToLevels(msg, { levels: [0, 1], factors: [1, 2] });
    assert.deepEqual([...levels[0].data].map((h) => (Number.isNaN(fromHalf(h)) ? null : fromHalf(h))), [1, 2, null, 4, 5, 6, 7, 8]);
    // The missing point is left out of its block's mean: (4 + 7 + 8) / 3.
    const coarse = [...levels[1].data].map(fromHalf);
    assert.equal(coarse[0], 3.5);
    assert.ok(Math.abs(coarse[1] - 19 / 3) < 5e-3);
});

test('an unsupported precision or a short data section throws', () => {
    const base = { nx: 2, ny: 1, lat1: 0, lon1: 0, dlat: 1, dlon: 1, refMs: REF_MS, values: [1, 2] };
    assert.throws(() => decodeGrib2ToLevels(geometGrib({ ...base, precision: 3 }), { levels: [0], factors: [1] }), /IEEE precision octet 3/);
    const short = geometGrib(base);
    const view = new DataView(short.buffer);
    // Declare one more value in section 5 than section 7 holds.
    for (let p = 16; ; p += view.getUint32(p)) if (short[p + 4] === 5) { view.setUint32(p + 5, 3); break; }
    assert.throws(() => decodeGrib2ToLevels(short, { levels: [0], factors: [1] }), /holds 2 values, the message declares 3/);
});
