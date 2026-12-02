import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PRECIP_TYPE_INPUTS, PRECIP_TYPE_PACKING, PRECIP_TYPE_PRODUCT, PRECIP_TYPE_SPAN, describePrecipTypeValue, fusePrecipTypeTile,
    mrmsInputDirs, mrmsSourceDir, precipFlagStamps,
} from '@edgewarn/web-utils/mrms';

const tile = (codes, codeBits, base = 0) => {
    const Array_ = codeBits === 8 ? Uint8Array : codeBits === 16 ? Uint16Array : Uint32Array;
    return { key: { level: 0, tx: 0, ty: 0 }, width: codes.length, height: 1, codeBits, base, data: Array_.from(codes).buffer };
};
const tenths = { R: 0, E: 0, D: 1 };
const whole = { R: 0, E: 0, D: 0 };
const fused = (t) => [...new Uint16Array(t.data)].map((code) => (code < 2 ? null : (code - 2) / 10));

test('fuses reflectivity with the flag: snow is offset one span, rain stays, the top is clamped and 0 dBZ is not drawn', () => {
    // Reflectivity codes in tenths of dBZ: 30, 2, 90 (above the top), 0 and missing.
    const refl = tile([302, 22, 902, 2, 1], 16);
    // Flag codes: snow (3) under the first pixel, rain (1) under the third.
    const flag = tile([5, 2, 3, 2, 5], 8);
    const out = fusePrecipTypeTile(refl, tenths, flag, whole);
    assert.deepEqual(out.key, refl.key);
    assert.equal(out.codeBits, 16);
    assert.equal(out.base, 0);
    assert.deepEqual(fused(out), [PRECIP_TYPE_SPAN + 30, 2, PRECIP_TYPE_SPAN - 0.1, null, null]);
    assert.deepEqual(PRECIP_TYPE_PACKING, { R: 0, E: 0, D: 1 });
});

test('a missing or mismatched flag tile draws everything as rain', () => {
    const refl = tile([302, 22], 32);
    assert.deepEqual(fused(fusePrecipTypeTile(refl, tenths, undefined, null)), [30, 2]);
    assert.deepEqual(fused(fusePrecipTypeTile(refl, tenths, tile([5], 8), whole)), [30, 2]);
});

test('flag files are the two-minute slot holding the scan, then the one before', () => {
    assert.deepEqual(precipFlagStamps('20261130-120039'), ['20261130-120000', '20261130-115800']);
    assert.deepEqual(precipFlagStamps('20261130-120237'), ['20261130-120200', '20261130-120000']);
    assert.deepEqual(precipFlagStamps('20261130-000039'), ['20261130-000000', '20261129-235800']);
    assert.deepEqual(precipFlagStamps('bad'), []);
});

test('fused values read back as type and dBZ; the derived product lists its reflectivity', () => {
    assert.deepEqual(describePrecipTypeValue(PRECIP_TYPE_SPAN + 5), { type: 'Snow', dbz: 5 });
    assert.deepEqual(describePrecipTypeValue(PRECIP_TYPE_SPAN - 0.1), { type: 'Rain', dbz: 84.9 });
    assert.equal(describePrecipTypeValue(-1), null);
    assert.equal(describePrecipTypeValue(Number.NaN), null);
    assert.equal(mrmsSourceDir(PRECIP_TYPE_PRODUCT), PRECIP_TYPE_INPUTS.reflectivity);
    assert.equal(mrmsSourceDir('MESH_00.50'), 'MESH_00.50');
    assert.deepEqual(mrmsInputDirs(PRECIP_TYPE_PRODUCT), [PRECIP_TYPE_INPUTS.reflectivity, PRECIP_TYPE_INPUTS.flag]);
    assert.deepEqual(mrmsInputDirs('MESH_00.50'), ['MESH_00.50']);
});
