import test from 'node:test';
import assert from 'node:assert/strict';
import { dealiasCut, dealiasSweep } from '../dist/index.js';

const ROWS = 360;
const GATES = 200;
const VN = 25;
const fold = (v) => ((((v + VN) % (2 * VN)) + 2 * VN) % (2 * VN)) - VN;

/** A uniform 40 m/s wind, which folds over a wide azimuth range at Vn = 25. `has(r, g)` limits the echo. */
function wind(has = () => true) {
    const azimuths = Float32Array.from({ length: ROWS }, (_, r) => r + 0.5);
    const truth = new Float32Array(ROWS * GATES).fill(NaN);
    for (let r = 0; r < ROWS; r++)
        for (let g = 0; g < GATES; g++)
            if (has(r, g)) truth[r * GATES + g] = 40 * Math.cos(((azimuths[r] - 70) * Math.PI) / 180);
    const velocity = truth.map(fold);
    return { truth, input: { rows: ROWS, gates: GATES, velocity, nyquist: new Float32Array(ROWS).fill(VN), azimuths, wrap: true } };
}

function assertMatches(actual, truth) {
    for (let i = 0; i < truth.length; i++) {
        if (Number.isNaN(truth[i])) assert.ok(Number.isNaN(actual[i]), `gate ${i} should stay missing`);
        else assert.ok(Math.abs(actual[i] - truth[i]) < 1e-3, `gate ${i}: ${actual[i]} != ${truth[i]}`);
    }
}

test('recovers a folded uniform wind over a full circle', () => {
    const { truth, input } = wind();
    assert.ok(input.velocity.some((v, i) => Math.abs(v - truth[i]) > 1));
    const result = dealiasSweep(input);
    assertMatches(result.velocity, truth);
    for (let i = 0; i < truth.length; i++)
        assert.ok(Math.abs(input.velocity[i] + 2 * result.folds[i] * VN - result.velocity[i]) < 1e-3);
});

test('places a detached echo against the main one, not at zero mean', () => {
    // Inner echo all round; outer patch where the true wind (about +40 m/s) is wholly folded.
    const { truth, input } = wind((r, g) => g < 100 || (g >= 120 && g < 160 && r >= 55 && r < 85));
    const result = dealiasSweep(input);
    assert.ok(result.groups >= 2);
    assertMatches(result.velocity, truth);
});

test('places an echo that covers one side of the radar, where the mean wind is not zero', () => {
    const { truth, input } = wind((r) => r >= 20 && r < 130);
    assertMatches(dealiasSweep(input).velocity, truth);
});

test('a thin noisy contact does not pull two echoes a fold apart', () => {
    // Two echoes joined by a one-gate bridge whose velocity steps up all the way, so its edges vote for a fold.
    const { truth, input } = wind((r, g) => g < 90 || g >= 93);
    const row = 70 * GATES;
    [0.6, 1.2, 1.8].forEach((step, n) => (input.velocity[row + 90 + n] = fold(truth[row + 89] + step * VN)));
    const out = dealiasSweep(input).velocity;
    for (let i = 0; i < truth.length; i++)
        if (!Number.isNaN(truth[i])) assert.ok(Math.abs(out[i] - truth[i]) < 1e-3, `gate ${i}: ${out[i]} != ${truth[i]}`);
});

test('an isolated noisy gate takes the fold of the surrounding wind', () => {
    const { truth, input } = wind();
    const i = 70 * GATES + 50;
    input.velocity[i] = fold(truth[i] - 14);
    const result = dealiasSweep(input);
    assert.ok(Math.abs(result.velocity[i] - (truth[i] - 14)) < 1e-3);
});

test('preserves a folded mesocyclone couplet', () => {
    const { truth, input } = wind();
    // A tight Rankine vortex (±45 m/s, 2-gate core) on the folded part of the wind. Gates on its shear line look
    // like noise, so they must be refolded against their neighbours, not against a wind averaged over kilometres.
    const core = 2,
        vrot = 45,
        row = 70,
        gate = 100;
    const inside = [];
    for (let r = row - 12; r <= row + 12; r++)
        for (let g = gate - 12; g <= gate + 12; g++) {
            const across = r - row,
                along = g - gate,
                d = Math.hypot(across, along);
            if (d > 12) continue;
            const tangential = d < core ? (vrot * d) / core : (vrot * core) / d;
            const i = r * GATES + g;
            truth[i] += d ? (tangential * across) / d : 0;
            input.velocity[i] = fold(truth[i]);
            inside.push(i);
        }
    const out = dealiasSweep(input).velocity;
    const wrong = inside.filter((i) => Math.abs(out[i] - truth[i]) > 1e-3);
    assert.equal(wrong.length, 0, `${wrong.length} of ${inside.length} vortex gates misfolded`);
});

test('handles an empty sweep and rejects inconsistent input', () => {
    const empty = { rows: 4, gates: 3, velocity: new Float32Array(12).fill(NaN), nyquist: new Float32Array(4).fill(VN), wrap: false };
    assert.ok(dealiasSweep(empty).velocity.every(Number.isNaN));
    assert.throws(() => dealiasSweep({ ...empty, velocity: new Float32Array(11) }), RangeError);
    assert.throws(() => dealiasSweep({ ...empty, nyquist: new Float32Array(4) }), RangeError);
    assert.throws(() => dealiasSweep({ ...empty, azimuths: new Float32Array(3) }), RangeError);
});

test('dealiasCut returns rows in the cut’s own order and checks the cut', () => {
    const { truth, input } = wind();
    const scale = 2,
        offset = 129,
        start = 200; // the sweep begins mid-circle, as real cuts do
    const data = new Uint8Array(ROWS * GATES);
    const expected = new Float32Array(ROWS * GATES);
    const azimuths = new Float32Array(ROWS);
    for (let row = 0; row < ROWS; row++) {
        const from = (row + start) % ROWS;
        azimuths[row] = input.azimuths[from];
        for (let g = 0; g < GATES; g++) {
            const code = Math.round(input.velocity[from * GATES + g] * scale + offset);
            data[row * GATES + g] = code;
            const coded = (code - offset) / scale;
            expected[row * GATES + g] = coded + 2 * VN * Math.round((truth[from * GATES + g] - coded) / (2 * VN));
        }
    }
    data[0] = 0;
    data[1] = 1;
    expected[0] = expected[1] = NaN;
    const field = { moment: 'VEL', rows: ROWS, gates: GATES, data, azimuths, scale, offset, nyquistMps: new Float32Array(ROWS).fill(VN) };
    assertMatches(dealiasCut(field).velocity, expected);
    assert.throws(() => dealiasCut({ ...field, moment: 'REF' }), /moment REF/);
    assert.throws(() => dealiasCut({ ...field, nyquistMps: undefined }), /no Nyquist/);
});
