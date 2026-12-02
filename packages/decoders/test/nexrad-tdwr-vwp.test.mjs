import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TDWR_SITES, TDWR_SITE_BY_ID, decodeLevel3Radial, decodeVadWindProfile, parseLevel3Header } from '@edgewarn/web-utils/nexrad';

// Real products: Oklahoma City TDWR base velocity (TV0, product 182) of 28 Apr 2024 03:00:59 UTC, and the
// Twin Lakes (KTLX) VAD wind profile (NVW, product 48) of 03:00:00 UTC. Expected values were read with
// Python from the files' bytes and the NVW text pages.
const fixture = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/nexrad/${name}`, import.meta.url)));

test('TDWR velocity decodes with its levels and 150 m bins', () => {
    const { header, field } = decodeLevel3Radial(fixture('tdwr-okc-tv0.bin'), 'VEL');
    assert.equal(header.productCode, 182);
    // Minimum -63.5 m/s in 0.5 m/s steps, as for super-resolution velocity.
    assert.deepEqual([header.scale, header.offset], [2, 129]);
    assert.equal(header.volumeStartMs, Date.UTC(2024, 3, 28, 3, 0, 59));
    assert.equal(header.elevation, 0.5);
    assert.deepEqual([field.rows, field.gates, field.gateSpacingMeters, field.firstGateMeters], [360, 592, 150, 75]);
    assert.deepEqual([...field.data.subarray(100, 106)], [109, 110, 110, 109, 108, 108]);
    assert.ok(Math.abs(field.azimuths[0] - 200.2) < 1e-4);
});

test('TDWR long-range reflectivity uses 300 m bins', () => {
    // The header of the TZL product is the TV0 one with product 186 and its own levels: -32 dBZ in 0.5 dB steps.
    const bytes = fixture('tdwr-okc-tv0.bin');
    const start = bytes.indexOf(0x0d, bytes.indexOf(0x0d, 0) + 3) + 3;
    const view = new DataView(bytes.buffer, bytes.byteOffset + start);
    view.setInt16(0, 186);
    view.setInt16(60, -320);
    const { header, field } = decodeLevel3Radial(bytes, 'REF');
    assert.deepEqual([header.productCode, header.scale, header.offset], [186, 2, 66]);
    assert.deepEqual([field.gateSpacingMeters, field.firstGateMeters], [300, 150]);
    assert.equal(parseLevel3Header(bytes.subarray(0, 256)).productCode, 186);
});

test('lists the TDWR sites with positions from their products', () => {
    assert.equal(TDWR_SITES.length, 45);
    assert.deepEqual(TDWR_SITE_BY_ID.get('TOKC'), {
        id: 'TOKC',
        name: 'OKC',
        lat: 35.276,
        lon: -97.51,
        elevationMeters: 398.7,
        stationType: 'TDWR',
    });
    assert.ok(TDWR_SITES.every((s) => /^T[A-Z]{3}$/.test(s.id)));
});

test('reads the VAD algorithm output of a wind profile product', () => {
    const vwp = decodeVadWindProfile(fixture('vwp-ktlx.bin'));
    assert.equal(vwp.volumeStartMs, Date.UTC(2024, 3, 28, 3));
    assert.deepEqual([vwp.lat, vwp.lon, vwp.radarHeightM], [35.333, -97.278, 389.2]);
    assert.equal(vwp.levels.length, 34);
    // `016  6.8  6.2  NA  227  018  7.9  NA  5.67  0.5`: 1600 ft, no vertical wind or divergence.
    assert.deepEqual(vwp.levels[0], {
        altitudeM: 488,
        u: 6.8,
        v: 6.2,
        w: null,
        directionDeg: 227,
        speedKt: 18,
        rmsKt: 7.9,
        divergence: null,
        slantRangeM: 10501,
        elevationDeg: 0.5,
    });
    // `023  11.9  11.9  -8.8  225  033  6.0  0.2840  16.20  0.5`: w in cm/s and divergence in 1e-3/s.
    const l = vwp.levels.find((x) => x.altitudeM === Math.round(2300 * 0.3048));
    assert.ok(Math.abs(l.w + 0.088) < 1e-12);
    assert.ok(Math.abs(l.divergence - 0.000284) < 1e-12);
    assert.equal(vwp.levels.at(-1).altitudeM, Math.round(28000 * 0.3048));
    assert.ok(vwp.levels.every((x, i) => i === 0 || x.altitudeM >= vwp.levels[i - 1].altitudeM));
});

test('a product that is not a wind profile is refused', () => {
    assert.throws(() => decodeVadWindProfile(fixture('tdwr-okc-tv0.bin')), /Not a VAD wind profile/);
    assert.throws(() => decodeVadWindProfile(new Uint8Array(50)), /Not a Level III product/);
    const cut = fixture('vwp-ktlx.bin').subarray(0, 6000);
    assert.throws(() => decodeVadWindProfile(cut), /tabular block/);
});
