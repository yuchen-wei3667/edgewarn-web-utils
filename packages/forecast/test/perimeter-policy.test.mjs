import test from 'node:test';
import assert from 'node:assert/strict';
import { ariIngested, deltaVEnabled, KT_MS, MI_KM, policyHash, ringKm, validatePolicy } from '../dist/index.js';
import { fnv1a32, gaussian, xoshiro128ss } from '../dist/perimeter/prng.js';

test('unit constants are the exact definitions', () => {
    assert.equal(MI_KM, 1.609344);
    assert.ok(Math.abs(KT_MS - 0.514444) < 1e-6);
    assert.ok(Math.abs(ringKm(10) - 19.09344) < 1e-12, '10 mi + 3 km');
    assert.equal(ariIngested || deltaVEnabled, false, 'both clauses are off until their feeds exist');
});

test('validatePolicy rejects each kind of bad value by name', () => {
    const cases = [
        [{ siteBufferKm: NaN }, /siteBufferKm must be a finite number/],
        [{ siteBufferKm: Infinity }, /siteBufferKm must be a finite number/],
        [{ siteBufferKm: '2' }, /siteBufferKm must be a finite number/],
        [{ siteBufferKm: 0 }, /siteBufferKm must be > 0/],
        [{ sigma0Km: -1 }, /sigma0Km must be ≥ 0/],
        [{ nRealizations: 10.5 }, /nRealizations must be an integer/],
        [{ upgradeCycles: 1.5 }, /upgradeCycles must be an integer/],
        [{ p2: 1.1 }, /p2 must be ≤ 1/],
        [{ torL4PHit: 1.1 }, /torL4PHit must be ≤ 1/],
        [{ p1: 0.3 }, /p1 must be < p2/],
        [{ refl10L1Dbz: 40 }, /refl10L1Dbz must be < refl10L2Dbz/],
        [{ sigmaVFloorMs: 6 }, /sigmaVFloorMs must be ≤ sigmaVPriorMs/],
        [{ maxCycleGapS: 119 }, /maxCycleGapS must be ≥ one cycle/],
        [{ qpeFfgWindowsH: [] }, /qpeFfgWindowsH/],
        [{ qpeFfgWindowsH: [1, 12] }, /qpeFfgWindowsH/],
        [{ tieOrder: ['convective', 'convective', 'lightning', 'flash_flood', 'nuisance'] }, /tieOrder/],
        [{ floorL4: 'TO.W' }, /floorL4 must be an array/],
        [{ polygonEdgeInside: 1 }, /polygonEdgeInside must be a boolean/],
        [{ etaRule: 'mean' }, /etaRule must be "medianOfCovering"/],
    ];
    for (const [over, want] of cases) assert.throws(() => validatePolicy(over), want, JSON.stringify(over));
});

test('validatePolicy accepts limits and signed values', () => {
    assert.equal(validatePolicy({ sigma0Km: 0 }).sigma0Km, 0);
    assert.equal(validatePolicy({ ciBtCrossC: -5 }).ciBtCrossC, -5, 'a temperature may be below zero');
    assert.equal(validatePolicy({ p2: 1 }).p2, 1);
    assert.equal(validatePolicy({ maxCycleGapS: 120 }).maxCycleGapS, 120);
    assert.equal(validatePolicy({ sigmaVFloorMs: 5.8 }).sigmaVFloorMs, 5.8);
    assert.equal(validatePolicy({ basinRainClearMmH: 0.1 }).basinRainClearMmH, 0.0999755859375, 'nearest half float');
});

test('policyHash is stable and changes with any value', () => {
    const base = policyHash(validatePolicy());
    assert.equal(policyHash(validatePolicy()), base);
    assert.notEqual(policyHash(validatePolicy({ p1: 0.11 })), base);
    assert.notEqual(policyHash(validatePolicy({ sptLiquidCodes: [1, 6] })), base);
});

test('fnv1a32 matches the published test vectors', () => {
    assert.equal(fnv1a32(''), 0x811c9dc5);
    assert.equal(fnv1a32('a'), 0xe40c292c);
    assert.equal(fnv1a32('foobar'), 0xbf9cf968);
});

test('the uniform source is seeded, in [0, 1) and flat', () => {
    const [a, b, c] = [xoshiro128ss(1), xoshiro128ss(1), xoshiro128ss(2)];
    const draws = Array.from({ length: 10_000 }, a);
    assert.deepEqual(draws.slice(0, 50), Array.from({ length: 50 }, b));
    assert.notEqual(draws[0], c());
    assert.ok(draws.every((v) => v >= 0 && v < 1));
    const bins = Array(10).fill(0);
    for (const v of draws) bins[Math.floor(v * 10)]++;
    const chi2 = bins.reduce((s, n) => s + (n - 1000) ** 2 / 1000, 0);
    assert.ok(chi2 < 27.9, `χ² ${chi2} on 9 degrees of freedom (p = 0.001)`);
});

test('gaussian stays finite at the ends of the uniform range', () => {
    const ends = [0, 0.25, 1 - 2 ** -32, 0.5];
    let i = 0;
    const normal = gaussian(() => ends[i++ % ends.length]);
    const v = Array.from({ length: 4 }, normal);
    assert.ok(v.every(Number.isFinite), `${v}`);
    assert.ok(Math.abs(v[2] + Math.sqrt(-2 * Math.log(2 ** -32))) < 1e-6, 'the largest radius it can draw, at half a turn');
});
