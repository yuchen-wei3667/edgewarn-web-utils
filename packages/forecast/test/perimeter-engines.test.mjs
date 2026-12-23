import test from 'node:test';
import assert from 'node:assert/strict';
import { freshState, validatePolicy } from '../dist/index.js';
import { exact, field, hazardOf, MIN, offset, perimeter, product, ringAround, rrfsFrame, SITE, square, storm, T0 } from './helpers/scene.mjs';

const HERE = [SITE.lat, SITE.lon];
const near = (actual, expected, tol, msg) =>
    assert.ok(Math.abs(actual - expected) <= tol, `${msg ?? ''} got ${actual}, want ${expected} ± ${tol}`);
const drivers = (result) => result.drivers.map((d) => d.name);
const at = (east, north, extra = {}) => {
    const [lat, lon] = offset(HERE, east, north);
    return { lat, lon, time: T0, ...extra };
};
/** One radar cell: 0.01° rows are 1.11195 km apart, so row k north of the site is k × 1.11195 km away. */
const ROW_KM = 1.11195;
const echo = (rowsNorth, value) => field(0, [{ at: [SITE.lat + rowsNorth * 0.01, SITE.lon], radiusKm: 0.3, value }]);

/** Centroid distance from which a 5-km square storm at 10 m/s first covers the site at minute `eta`. */
const kmForEta = (eta) => 7.04 + 0.6 * (eta - 0.5);
const PS = { hail: 0, wind: 0, tornado: 0, any: 0 };

// ---- Rings (statute miles + 3 km) ------------------------------------------------------------------------------------

test('lightning rings are miles plus the 3 km location pad', () => {
    const p = perimeter();
    near(p.lightningRingKm(6), 12.656064, 1e-9);
    near(p.lightningRingKm(10), 19.09344, 1e-9);
    near(p.lightningRingKm(15), 27.14016, 1e-9);
    near(p.lightningRingKm(25), 43.2336, 1e-9);
});

test('lightning level and shelter tag change at the rings', () => {
    for (const [km, level, tags] of [
        [12.65, 3, ['shelter_must_be_complete']],
        [12.67, 3, []],
        [19.08, 3, []],
        [19.11, 2, []],
        [27.13, 2, []],
        [27.15, 0, []],
    ]) {
        const [r] = perimeter({ glm: [at(km * 0.6, km * 0.8)] }).lightning();
        assert.equal(r.engineLevel, level, `${km} km`);
        assert.deepEqual(r.tags, tags, `${km} km`);
        near(r.distanceMi, km / 1.609344, 1e-6);
        near(r.bearingDeg, 36.8699, 1e-3, 'atan(0.6 / 0.8)');
    }
});

test('lightning takes the nearest group and ignores one without a position', () => {
    const [r] = perimeter({ glm: [at(40, 0), at(NaN, 0), at(-8, 0), at(20, 0)] }).lightning();
    near(r.distanceMi, 8 / 1.609344, 1e-6);
    near(r.bearingDeg, 270, 1e-6);
    const [none] = perimeter({ glm: [{ lat: NaN, lon: NaN, time: T0 }] }).lightning();
    assert.equal(none.engineLevel, 0);
    assert.equal(none.distanceMi, null);
});

test('lightning over the dateline is as near as it is', () => {
    const site = { ...SITE, lat: 52, lon: 179.95 };
    const [lat, lon] = offset([52, 179.95], 15, 0);
    assert.ok(lon < 0);
    const [r] = perimeter({ glm: [{ lat, lon, time: T0 }] }, { site }).lightning();
    assert.equal(r.engineLevel, 3);
    near(r.bearingDeg, 90, 1e-6);
});

test('a distant group is L1 only when its storm can reach the 10-mi ring in 30 min', () => {
    const level = (km, spec, groupKm) => perimeter({ objects: [storm('a', spec(km))], glm: [at(groupKm, 0)] }).lightning()[0];
    // Stationary at 49 km: the 3σ envelope needs 49 min (see envelopeReaches). Closing at 15 m/s it takes far less.
    const stationary = level(49, (km) => ({ east: km }), 43.1);
    assert.equal(stationary.engineLevel, 0);
    const closing = level(49, (km) => ({ east: km, uMs: -15 }), 43.1);
    assert.equal(closing.engineLevel, 1);
    assert.deepEqual(closing.drivers.at(-1), { name: 'approaching_object', value: 'a' });
    assert.equal(level(49, (km) => ({ east: km, uMs: -15 }), 43.4).engineLevel, 0, 'outside 25 mi + 3 km');
    assert.equal(perimeter({ glm: [at(35, 0)] }).lightning()[0].engineLevel, 0, 'a group in no storm');
});

test('−10 °C reflectivity: 40 dBZ inside 10 mi + 3 km is L2, 35 dBZ is L1', () => {
    const level = (rows, dbz) => perimeter({ fields: { refl_m10: echo(rows, dbz) } }).lightning()[0].engineLevel;
    assert.equal(level(17, 40), 2, `${17 * ROW_KM} km`);
    assert.equal(level(17, 39.5), 1);
    assert.equal(level(17, 34.5), 0);
    assert.equal(level(18, 60), 1, '20.0 km is past the 19.09 km ring');
    assert.equal(level(21, 35), 1, '23.4 km');
    assert.equal(level(25, 60), 0, '27.8 km');
    const [r] = perimeter({ fields: { refl_m10: echo(5, 45) } }).lightning();
    assert.equal(r.certainty, 'RADAR-INDICATED');
});

test('−10 °C reflectivity counts for L1 only within 24.14 km', { todo: 'BUG PointPerimeter.ts:539 vs thresholds.ts:72 — the rule says “≥ 35 within 24.14 km” (15 mi), the engine pads radar with the GLM location error and uses 27.14 km' }, () => {
    const [r] = perimeter({ fields: { refl_m10: echo(23, 60) } }).lightning(); // 25.6 km
    assert.equal(r.engineLevel, 0);
});

test('lightning without radar is partial, and stale radar is not read', () => {
    const fields = { refl_m10: echo(5, 60) };
    const [r] = perimeter({ fields, ages: { mrms: 361 } }).lightning();
    assert.equal(r.engineLevel, 0);
    assert.equal(r.partial, true);
    assert.equal(perimeter({ fields, ages: { mrms: 360 } }).lightning()[0].engineLevel, 2, 'six minutes is still fresh');
});

// ---- Convective ----------------------------------------------------------------------------------------------------

const lone = (eta, parts = {}, opts = {}) =>
    perimeter({ objects: [storm('a', { east: -kmForEta(eta), uMs: 10 })], ...parts }, { policy: exact, ...opts }).convective()[0];

test('P_site thresholds: 10% is L1 and 30% is L2, inclusive', () => {
    for (const [p, level] of [[0.0999, 0], [0.1, 1], [0.2999, 1], [0.3, 2], [1, 2]]) {
        const r = lone(20, { probSevere: { a: { ...PS, hail: p } } });
        assert.equal(r.pObject, p, 'P_hit is 1 without spread');
        assert.equal(r.engineLevel, level, `P = ${p}`);
        assert.equal(r.etaMin, level ? 20 : null);
    }
});

test('StormProb is a percentage and has no arrival time', () => {
    for (const [percent, level] of [[9.9, 0], [10, 1], [29, 1], [30, 2], [100, 2]]) {
        const [r] = perimeter({ fields: { stormprob: field(percent) } }).convective();
        near(r.pField, percent / 100, 1e-4);
        assert.equal(r.engineLevel, level, `${percent}%`);
        if (level) assert.deepEqual([r.certainty, r.urgency, r.etaMin, r.stormId], ['FORECAST', 'Expected', null, null]);
    }
    const outside = field(0, [{ at: offset(HERE, 0, 4), radiusKm: 1, value: 90 }]);
    assert.equal(perimeter({ fields: { stormprob: outside } }).convective()[0].engineLevel, 0, 'only the 2 km buffer counts');
});

test('the larger of storm and field probability wins, never their sum', () => {
    const run = (ps, percent) => lone(10, { probSevere: { a: { ...PS, wind: ps } }, fields: { stormprob: field(percent) } });
    const storm50 = run(0.5, 25);
    assert.deepEqual([storm50.pSite, storm50.certainty, storm50.stormId], [0.5, 'RADAR-INDICATED', 'a']);
    const field50 = run(0.25, 50);
    assert.deepEqual([field50.pSite, field50.certainty, field50.stormId, field50.etaMin], [0.5, 'FORECAST', null, null]);
    assert.equal(run(0.09, 9).engineLevel, 0);
});

test('stale ProbSevere or StormProb is left out and flagged partial', () => {
    const parts = { probSevere: { a: { ...PS, hail: 0.9 } }, fields: { stormprob: field(20) } };
    const noPs = lone(10, { ...parts, ages: { probsevere: 361 } });
    assert.deepEqual([noPs.pObject, noPs.engineLevel, noPs.partial], [null, 1, true]);
    const noSp = lone(10, { ...parts, ages: { stormprob: 241 } });
    assert.deepEqual([noSp.pField, noSp.engineLevel, noSp.partial], [null, 2, true]);
});

test('a missing probability for one sub-hazard does not hide the others', { todo: 'BUG PointPerimeter.ts:412-415 — NaN is not null, becomes the running best, and no later comparison with NaN can replace it' }, () => {
    const r = lone(10, { probSevere: { a: { hail: NaN, wind: 0.1, tornado: 0.6, any: 0.6 } } });
    assert.equal(r.pObject, 0.6);
    assert.equal(r.engineLevel, 2);
});

const lsr = (type, over = {}) => ({ ...at(-20, 0), type, magnitude: null, ...over });
/** A confirmed storm arriving at `eta` with the report on its centroid. */
const confirmed = (eta, over) => {
    const [lat, lon] = offset(HERE, -kmForEta(eta), 0);
    return lone(eta, { lsrs: [lsr('hail', { lat, lon, ...over })] });
};

test('a report raises L3 only when the storm arrives within 30 min', () => {
    const r = confirmed(30);
    assert.deepEqual([r.engineLevel, r.etaMin, r.certainty, r.urgency], [3, 30, 'OBSERVED', 'Expected']);
    assert.equal(confirmed(31).engineLevel, 0);
    assert.equal(confirmed(15).urgency, 'Immediate');
    assert.equal(confirmed(16).urgency, 'Expected');
});

test('only a tornado reaches L4, and only within 20 min', () => {
    assert.equal(confirmed(20, { type: 'tornado' }).engineLevel, 4);
    assert.equal(confirmed(21, { type: 'tornado' }).engineLevel, 3);
    assert.equal(confirmed(5, { type: 'wind' }).engineLevel, 3);
    assert.equal(confirmed(5, { type: 'flood' }).engineLevel, 0, 'not a convective report');
    assert.equal(confirmed(5, { type: 'other' }).engineLevel, 0);
});

test('gusts confirm wind from 50 knots, not 50 mph', () => {
    const run = (gustKt) => lone(10, { gusts: [{ ...at(-kmForEta(10), 0), gustKt, stationId: 'KOKC' }] });
    assert.equal(run(50).engineLevel, 3);
    assert.match(run(50).drivers.at(-1).value, /KOKC 50 kt/);
    assert.equal(run(49.9).engineLevel, 0);
    assert.equal(run(43.4).engineLevel, 0, '50 mph');
});

test('an OBSERVED tag in a warning around the storm confirms it; radar-indicated does not', () => {
    const around = ringAround(offset(HERE, -kmForEta(10), 0), square(4));
    const run = (over) => lone(10, { nws: [product('SV', 'W', { polygon: around, ...over })] });
    assert.equal(run({ tornadoDetection: 'OBSERVED' }).engineLevel, 4);
    assert.equal(run({ hailThreat: 'Observed' }).engineLevel, 3, 'case does not matter');
    assert.equal(run({ windThreat: 'OBSERVED' }).engineLevel, 3);
    assert.equal(run({ windThreat: 'RADAR INDICATED' }).engineLevel, 0);
    assert.equal(run({ windThreat: 'OBSERVED', polygon: null }).engineLevel, 0);
    assert.equal(run({ windThreat: 'OBSERVED', polygon: ringAround(HERE, square(4)) }).engineLevel, 0, 'warning elsewhere');
});

test('the worst confirmed storm wins, and of equals the first to arrive', () => {
    const [slow, fast] = [storm('slow', { east: -kmForEta(25), uMs: 10 }), storm('fast', { east: kmForEta(12), uMs: -10 })];
    const run = (types) =>
        perimeter({ objects: [slow, fast], lsrs: [{ ...slow, time: T0, type: types[0], magnitude: 1.5 }, { ...fast, time: T0, type: types[1], magnitude: null }] }, { policy: exact }).convective()[0];
    const tie = run(['hail', 'hail']);
    assert.deepEqual([tie.stormId, tie.etaMin], ['fast', 12]);
    const tornado = run(['hail', 'tornado']);
    assert.deepEqual([tornado.stormId, tornado.engineLevel], ['fast', 4]);
});

// ---- Flash flood ---------------------------------------------------------------------------------------------------

const BASIN = ringAround(HERE, square(10));
const channelCell = [SITE.lon, SITE.lat + 0.03];
const river = { ...SITE, reachId: '123', reachGeometry: { basin: BASIN, channel: [channelCell, channelCell, [0, 0]] }, gaugeIds: ['G1'] };
const CATEGORIES = { action: 10, minor: 12, moderate: 15, major: 18 };
const gauge = (stagesFt, over = {}) => ({ id: 'G1', validTime: T0, stagesFt, categoriesFt: CATEGORIES, forecastMaxFt12h: null, reRiseWithin12h: false, ...over });
const ratios = (v) => ({ qpe_ffg_ref_1h: field(v), qpe_ffg_ref_3h: field(0.1), qpe_ffg_ref_6h: field(0.1) });
const musAt = (v) => ({ flash_mus: field(0, [{ at: [channelCell[1], channelCell[0]], radiusKm: 0.3, value: v }]) });
const flood = (parts, site = river, opts = {}) => perimeter(parts, { site, ...opts }).flashFlood()[0];

test('QPE/FFG alone: 0.5 is L1, 0.75 is L2, and no more', () => {
    for (const [v, level] of [[0.49, 0], [0.5, 1], [0.74, 1], [0.75, 2], [3, 2]])
        assert.equal(flood({ fields: ratios(v) }).engineLevel, level, `ratio ${v}`);
    const sixHour = { ...ratios(0.1), qpe_ffg_ref_6h: field(0.6) };
    assert.equal(flood({ fields: sixHour }).engineLevel, 1, 'any window counts');
    const oneMissing = { ...ratios(0.8), qpe_ffg_ref_3h: field(NaN) };
    assert.equal(flood({ fields: oneMissing }).engineLevel, 2, 'a missing window does not hide the others');
});

test('QPE/FFG is read over the basin, or the 2 km buffer without one', () => {
    const wet = (north) => ({ qpe_ffg_ref_1h: field(0, [{ at: offset(HERE, 0, north), radiusKm: 1, value: 0.9 }]) });
    assert.equal(flood({ fields: wet(8) }).engineLevel, 2);
    assert.equal(flood({ fields: wet(12) }).engineLevel, 0, 'upstream of nothing');
    assert.equal(flood({ fields: wet(8) }, SITE).engineLevel, 0, 'no basin: buffer only');
    const bowtie = { ...river, reachGeometry: { basin: ringAround(HERE, [[-10, -10], [10, 10], [10, -10], [-10, 10]]), channel: [] } };
    assert.equal(flood({ fields: wet(8) }, bowtie).engineLevel, 0, 'the open top of a bow-tie basin is outside it');
});

test('unit streamflow: 1 m³/s/km² in a channel cell is L2, and L3 with QPE/FFG ≥ 1', () => {
    assert.equal(flood({ fields: musAt(1) }).engineLevel, 2);
    assert.equal(flood({ fields: musAt(0.99) }).engineLevel, 0);
    assert.equal(flood({ fields: { ...musAt(1), ...ratios(1) } }).engineLevel, 3);
    assert.equal(flood({ fields: { ...musAt(1), ...ratios(0.99) } }).engineLevel, 2);
    assert.equal(flood({ fields: { flash_mus: field(0, [{ at: offset(HERE, 5, 0), radiusKm: 1, value: 50 }]) } }).engineLevel, 0, 'off the channel');
    assert.equal(flood({ fields: musAt(5) }, SITE).engineLevel, 0, 'no reach');
    const stale = flood({ fields: musAt(5), ages: { flash: 1801 } });
    assert.deepEqual([stale.engineLevel, stale.partial], [0, true]);
});

test('gauges: stage against category, with L3 and L4 only on the floodplain', () => {
    const plain = { ...river, floodplain: true };
    for (const [stage, off, on] of [[9.99, 0, 0], [10, 2, 2], [12, 2, 3], [17.9, 2, 3], [18, 2, 4]]) {
        const gauges = { G1: gauge([stage]) };
        assert.equal(flood({ gauges }).engineLevel, off, `${stage} ft off the floodplain`);
        assert.equal(flood({ gauges }, plain).engineLevel, on, `${stage} ft on the floodplain`);
    }
    const action = { gauges: { G1: gauge([10]) } };
    assert.equal(flood({ ...action, fields: musAt(1) }, plain).engineLevel, 3, 'action stage with streamflow');
    assert.equal(flood({ ...action, fields: ratios(1) }, plain).engineLevel, 3, 'action stage with rain');
    assert.equal(flood({ ...action, fields: ratios(0.99) }, plain).engineLevel, 2);
    assert.equal(flood(action).certainty, 'OBSERVED');
    assert.equal(flood({ fields: ratios(0.8) }).certainty, 'RADAR-INDICATED');
});

test('gauges: the highest of several counts; unset categories and unknown stages do not', () => {
    const site = { ...river, floodplain: true, gaugeIds: ['G1', 'G2', 'absent'] };
    assert.equal(flood({ gauges: { G1: gauge([18]), G2: gauge([10], { id: 'G2' }) } }, site).engineLevel, 4);
    assert.equal(flood({ gauges: { G1: gauge([10]), G2: gauge([18], { id: 'G2' }) } }, site).engineLevel, 4);
    const none = { action: null, minor: null, moderate: null, major: null };
    assert.equal(flood({ gauges: { G1: gauge([99], { categoriesFt: none }) } }, site).engineLevel, 0);
    assert.equal(flood({ gauges: { G1: gauge([]) } }, site).engineLevel, 0);
    assert.equal(flood({ gauges: { G1: gauge([NaN]) } }, site).engineLevel, 0);
});

test('a river forecast to reach action stage is L1 while the forecast is fresh', () => {
    const run = (ft, ages) => flood({ gauges: { G1: gauge([5], { forecastMaxFt12h: ft }) }, ages });
    assert.equal(run(10).engineLevel, 1);
    assert.equal(run(9.9).engineLevel, 0);
    assert.equal(run(null).engineLevel, 0);
    assert.equal(run(10, { nwps: 24 * 3600 + 1 }).engineLevel, 0);
});

test('masked RFCs ignore QPE/FFG alone; the Northwest only west of 121.5°W', () => {
    const run = (rfc, lon, fields = ratios(0.9)) => flood({ fields }, { ...SITE, rfc, lon }).engineLevel;
    for (const [rfc, lon, level] of [['CBRFC', -110, 0], ['CNRFC', -120, 0], ['NWRFC', -121.51, 0], ['NWRFC', -121.5, 2], ['NWRFC', -118, 2], [null, -118, 2], ['ABRFC', -97.5, 2]])
        assert.equal(run(rfc, lon), level, `${rfc} at ${lon}`);
    assert.equal(flood({ fields: { ...ratios(1), ...musAt(1) } }, { ...river, rfc: 'CBRFC' }).engineLevel, 3, 'corroborated by streamflow it still counts');
});

// ---- Nuisance ------------------------------------------------------------------------------------------------------

const nuisance = (parts, opts = {}) => perimeter(parts, { policy: exact, ...opts }).nuisance();

test('rain over the site is heavy above 7.62 mm/h', () => {
    // 7.62 itself is stored as the nearest half float, which is the threshold: not above it.
    assert.equal(nuisance({ fields: { spr_mean6: field(7.62) } }).engineLevel, 0);
    const r = nuisance({ fields: { spr_mean6: field(7.7) } });
    assert.deepEqual([r.engineLevel, r.etaMin, drivers(r)], [1, 0, ['heavy_rain']]);
    assert.equal(nuisance({ fields: { spr_mean6: field(0, [{ at: offset(HERE, 0, 4), radiusKm: 1, value: 50 }]) } }).engineLevel, 0, 'beyond the 2 km buffer');
});

test('hail is possible from the hail code or any MESH, unless the freezing level is too high', () => {
    const wbz = (km) => ({ rrfs: [rrfsFrame(T0, { wbz_km_agl: km })] });
    assert.equal(nuisance({ fields: { spt: field(7) } }).engineLevel, 2);
    assert.equal(nuisance({ fields: { spt: field(6) } }).engineLevel, 0);
    assert.equal(nuisance({ fields: { mesh: field(0.5) } }).engineLevel, 2);
    assert.equal(nuisance({ fields: { mesh: field(0) } }).engineLevel, 0);
    assert.equal(nuisance({ fields: { mesh: field(20) }, ...wbz(3.875) }).engineLevel, 2);
    assert.equal(nuisance({ fields: { mesh: field(20) }, ...wbz(4) }).engineLevel, 0);
    const unknown = nuisance({ fields: { mesh: field(20) }, rrfs: null });
    assert.deepEqual([unknown.engineLevel, unknown.partial], [2, true], 'no sounding: keep the flag, say partial');
});

test('the wet-bulb zero comes from the RRFS frame nearest the cycle', () => {
    const frames = (...pairs) => ({ fields: { mesh: field(20) }, rrfs: pairs.map(([min, km]) => rrfsFrame(T0 + min * MIN, { wbz_km_agl: km })) });
    assert.equal(nuisance(frames([-60, 3], [20, 5], [60, 3])).engineLevel, 0);
    assert.equal(nuisance(frames([-20, 3], [40, 5])).engineLevel, 2);
});

test('rain, wind and hail flags look 30 minutes ahead', () => {
    const run = (eta, build) => {
        const s = storm('a', { east: -kmForEta(eta), uMs: 10 });
        return nuisance({ objects: [s], ...build([s.lat, s.lon]) });
    };
    // Outflow: the polygon grown by 10 km arrives 10 / 0.6 = 16.7 min before the polygon.
    const wind = (p) => () => ({ probSevere: { a: { ...PS, wind: p } } });
    const flag = run(46, wind(0.1));
    assert.equal(flag.engineLevel, 2);
    assert.deepEqual(drivers(flag), ['wind_flag']);
    assert.ok(flag.etaMin >= 28 && flag.etaMin <= 30, `${flag.etaMin}`);
    assert.equal(run(49, wind(0.1)).engineLevel, 0, 'more than 30 min off');
    assert.equal(run(46, wind(0.09)).engineLevel, 0);
    // A 3 km core of rain or hail on the centroid: about 2 km behind the polygon edge, so about 3 min later.
    const core = (name, value) => (c) => ({ fields: { [name]: field(0, [{ at: c, radiusKm: 3, value }]) } });
    const rain = run(20, core('spr_mean6', 20));
    assert.deepEqual([rain.engineLevel, rain.stormId, drivers(rain)], [1, 'a', ['heavy_rain_eta']]);
    near(rain.etaMin, 23, 2);
    assert.equal(run(32, core('spr_mean6', 20)).engineLevel, 0);
    const hail = run(20, core('mesh', 5));
    assert.deepEqual([hail.engineLevel, drivers(hail)], [2, ['hail_possible']]);
    assert.equal(run(32, core('mesh', 5)).engineLevel, 0);
});

test('of two flags at one level the earlier sets the time', () => {
    const objects = [storm('late', { east: -kmForEta(40), uMs: 10 }), storm('soon', { east: kmForEta(25), uMs: -10 })];
    const r = nuisance({ objects, probSevere: { late: { ...PS, wind: 0.5 }, soon: { ...PS, wind: 0.2 } } });
    assert.equal(r.stormId, 'soon');
    assert.equal(r.drivers.length, 2);
});

// ---- Initiation ----------------------------------------------------------------------------------------------------

const DAY = T0;
const ripe = { mlcape: 1000, mucape: 1500, lfc_m: 900, pbl_m: 1000 };
const cooling = (east, over = {}) => ({ ...at(east, 0), btC: -1, btPrevC: 4, coolingK15: 5, btdRiseK15: 0, ...over });
const initiation = (frames, cumulus = [], parts = {}) =>
    perimeter({ rrfs: frames.map(([min, over]) => rrfsFrame(DAY + min * MIN, over)), abi: { cumulus }, ...parts }).initiation();

test('an ingredient zone needs instability and lift', () => {
    const level = (over) => initiation([[0, over]]).engineLevel;
    assert.equal(level(ripe), 1);
    assert.equal(level({ ...ripe, mlcape: 0 }), 1, 'elevated instability');
    assert.equal(level({ ...ripe, mlcape: 0, mucape: 0 }), 0, 'none');
    assert.equal(level({ ...ripe, lfc_m: 1000 }), 1, 'LFC at the PBL top');
    assert.equal(level({ ...ripe, lfc_m: 1001 }), 0, 'capped');
    assert.equal(level({ ...ripe, lfc_m: NaN }), 0, 'no LFC');
    assert.equal(level({ ...ripe, lfc_m: NaN, conv10m: 2e-4 }), 1, 'forced by convergence');
    assert.equal(level({ ...ripe, lfc_m: NaN, conv10m: 0.5e-4 }), 0);
    assert.equal(level({ ...ripe, mlcape: NaN, mucape: NaN }), 0, 'unknown instability is not instability');
});

test('the zone counts within 40 km of the site', () => {
    const spot = (km) => ({ ...ripe, mucape: 0, mlcape: field(0, [{ at: offset(HERE, 0, km), radiusKm: 0.8, value: 1000 }]) });
    assert.equal(initiation([[0, spot(38)]]).engineLevel, 1);
    assert.equal(initiation([[0, spot(42)]]).engineLevel, 0);
});

test('RRFS frames count within an hour either side, and arrival only ahead', () => {
    assert.equal(initiation([[-60, ripe]]).engineLevel, 1);
    assert.equal(initiation([[-61, ripe]]).engineLevel, 0);
    assert.equal(initiation([[61, ripe]]).engineLevel, 0);
    assert.equal(initiation([[-30, ripe]], [cooling(10)]).engineLevel, 1, 'the zone has been, so no trigger');
    const r = initiation([[60, ripe], [15, ripe], [-15, ripe]], [cooling(10)]);
    assert.deepEqual([r.engineLevel, r.etaMin, r.certainty, r.urgency], [2, 15, 'FORECAST', 'Immediate']);
});

test('a cumulus triggers by freezing over while cooling fast, or by glaciating', () => {
    const run = (cu) => initiation([[0, ripe]], [cu]);
    assert.equal(run(cooling(10)).drivers.at(-1).value, 'ir_cooling');
    assert.equal(run(cooling(10, { btC: 0, coolingK15: 4 })).engineLevel, 2, 'both limits inclusive');
    assert.equal(run(cooling(10, { coolingK15: 3.9 })).engineLevel, 1, 'too slow');
    assert.equal(run(cooling(10, { btC: 1 })).engineLevel, 1, 'still warm');
    assert.equal(run(cooling(10, { btPrevC: -2 })).engineLevel, 1, 'was already cold');
    assert.equal(run(cooling(10, { btC: -30, btPrevC: -20, btdRiseK15: 3 })).drivers.at(-1).value, 'glaciation');
    assert.equal(run(cooling(39.9)).engineLevel, 2);
    assert.equal(run(cooling(40.1)).engineLevel, 1, 'too far');
    assert.equal(run(cooling(10, { btC: NaN, coolingK15: NaN, btdRiseK15: NaN })).engineLevel, 1);
});

test('a cumulus inside a tracked storm no longer triggers', () => {
    const objects = [storm('a', { east: 10 })];
    assert.equal(initiation([[0, ripe]], [cooling(12)], { objects }).engineLevel, 1);
    assert.equal(initiation([[0, ripe]], [cooling(12), cooling(-12)], { objects }).engineLevel, 2, 'the next one still can');
});

test('no RRFS is unknown, not clear', () => {
    assert.equal(perimeter({ rrfs: null }).initiation().engineLevel, null);
    assert.equal(perimeter({ ages: { rrfs: 4 * 3600 + 1 } }).initiation().engineLevel, null);
});

// ---- NWS floor -----------------------------------------------------------------------------------------------------

const floorsOf = (products, site = SITE, parts = {}, opts = {}) => perimeter({ nws: products, ...parts }, { site, ...opts }).nwsFloor()[0];

test('each product sets its level on its hazard', () => {
    const watch = { polygon: null, ugc: ['OKC109'] };
    const cases = [
        ['TO', 'W', {}, 'convective', 4],
        ['EW', 'W', {}, 'convective', 4],
        ['SV', 'W', { thunderstormDamageThreat: 'DESTRUCTIVE' }, 'convective', 4],
        ['SV', 'W', { thunderstormDamageThreat: 'CONSIDERABLE' }, 'convective', 3],
        ['SV', 'W', {}, 'convective', 3],
        ['TO', 'A', watch, 'convective', 1],
        ['SV', 'A', watch, 'convective', 1],
        ['FF', 'W', { flashFloodDamageThreat: 'catastrophic' }, 'flash_flood', 4],
        ['FF', 'W', { flashFloodDamageThreat: 'CONSIDERABLE' }, 'flash_flood', 3],
        ['FF', 'W', {}, 'flash_flood', 3],
        ['FA', 'W', {}, 'flash_flood', 3],
        ['FA', 'Y', {}, 'flash_flood', 2],
        ['FL', 'Y', {}, 'flash_flood', 2],
        ['FF', 'A', watch, 'flash_flood', 1],
        ['FA', 'A', watch, 'flash_flood', 1],
    ];
    for (const [phen, sig, over, hazard, level] of cases) {
        const floors = floorsOf([product(phen, sig, over)]);
        assert.deepEqual(Object.keys(floors), [hazard], `${phen}.${sig}`);
        assert.equal(floors[hazard].level, level, `${phen}.${sig} ${JSON.stringify(over)}`);
    }
    for (const [phen, sig] of [['WI', 'Y'], ['HT', 'Y'], ['TO', 'S']]) assert.deepEqual(floorsOf([product(phen, sig)]), {}, `${phen}.${sig}`);
});

test('a river flood warning depends on the floodplain and the reach', () => {
    const run = (site) => floorsOf([product('FL', 'W')], { ...SITE, ...site }).flash_flood?.level;
    assert.equal(run({ floodplain: true }), 3);
    assert.equal(run({ reachId: 'r' }), 2);
    assert.equal(run({}), undefined);
});

test('FF.W CONSIDERABLE is L4 with streamflow ≥ 5 or a gauge at major', () => {
    const warning = [product('FF', 'W', { flashFloodDamageThreat: 'CONSIDERABLE' })];
    const run = (parts) => floorsOf(warning, river, parts).flash_flood.level;
    assert.equal(run({ fields: musAt(5) }), 4);
    assert.equal(run({ fields: musAt(4.9) }), 3);
    assert.equal(run({ gauges: { G1: gauge([18]) } }), 4);
    assert.equal(run({ gauges: { G1: gauge([17]) } }), 3);
});

test('a special weather statement counts for 40 mph wind or any hail, with a polygon', () => {
    const run = (over) => floorsOf([product('', '', { event: 'Special Weather Statement', ugc: SITE.ugc, ...over })]).convective?.level;
    assert.equal(run({ maxWindGustMph: 40 }), 2);
    assert.equal(run({ maxWindGustMph: 39 }), undefined);
    assert.equal(run({ maxHailSizeIn: 0.25 }), 2);
    assert.equal(run({ maxHailSizeIn: 0 }), undefined);
    assert.equal(run({ maxWindGustMph: 50, polygon: null }), undefined, 'zone-wide statements are not storms');
    assert.equal(run({}), undefined);
});

test('the highest floor per hazard wins, in either order', () => {
    const [tor, svr] = [product('TO', 'W'), product('SV', 'W')];
    for (const list of [[tor, svr], [svr, tor]]) assert.equal(floorsOf(list).convective.product, tor.key);
    const mixed = floorsOf([tor, product('FF', 'W')]);
    assert.deepEqual([mixed.convective.level, mixed.flash_flood.level], [4, 3]);
});

test('coverage: watches by county, warnings by polygon, a warning without one by county', () => {
    const p = perimeter();
    const elsewhere = ringAround(offset(HERE, 100, 0), square(10));
    assert.equal(p.covers(product('TO', 'W', { polygon: elsewhere, ugc: ['OKC109'] })), false);
    assert.equal(p.covers(product('TO', 'A', { polygon: elsewhere, ugc: ['OKC109'] })), true);
    assert.equal(p.covers(product('TO', 'A', { ugc: ['TXC001'] })), false, 'inside the watch box, not in its counties');
    assert.equal(p.covers(product('FF', 'W', { polygon: null, ugc: ['OKZ025'] })), true);
    assert.equal(p.covers(product('FF', 'W', { polygon: elsewhere.slice(0, 2), ugc: ['OKZ025'] })), true, 'two points are no polygon');
    assert.equal(p.covers(product('FF', 'W', { polygon: null })), false);
});

test('a site on a polygon edge or corner is covered unless the policy says otherwise', () => {
    const onEdge = ringAround(HERE, [[0, -10], [0, 10], [10, 10], [10, -10]]); // its west side is the site's meridian
    const onCorner = ringAround(HERE, [[0, 0], [10, 0], [10, 10], [0, 10]]);
    const open = validatePolicy({ polygonEdgeInside: false });
    for (const [name, polygon] of Object.entries({ onEdge, onCorner })) {
        assert.equal(perimeter().covers(product('TO', 'W', { polygon })), true, name);
        assert.equal(perimeter({}, { policy: open }).covers(product('TO', 'W', { polygon })), false, name);
    }
});

test('warning polygons: closed or open, over the dateline, self-crossing, or without area', () => {
    const covers = (points, site = SITE) => {
        const polygon = Array.isArray(points[0]) ? ringAround([site.lat, site.lon], points) : points;
        return perimeter({}, { site }).covers(product('TO', 'W', { polygon }));
    };
    const box = square(10);
    assert.equal(covers(box), true);
    assert.equal(covers([...box, box[0]]), true, 'closed');
    const aleutian = { ...SITE, lat: 52, lon: 179.95 };
    assert.equal(covers(box, aleutian), true, 'the ring straddles ±180');
    assert.equal(covers(box.map(([e, n]) => [e + 12, n]), aleutian), false, 'wholly past it');
    assert.equal(covers([[-10, -4], [10, 16], [10, -4], [-10, 16]]), false, 'the site is in the open bottom of a bow-tie');
    assert.equal(covers([[-4, -10], [16, 10], [-4, 10], [16, -10]]), false, 'or its open side');
    assert.equal(covers([[-10, 5], [10, 5], [0, 5]]), false, 'a sliver beside the site');
});

test('a long east–west polygon edge is straight in latitude, as GeoJSON defines it', { todo: 'BUG PointPerimeter.ts:294-301 — edges are drawn straight in the site’s azimuthal frame; RFC 7946 §3.1.1 makes them straight in lon/lat, so a site within ~0.3 km of a 150-km edge is misclassified (error grows as length²)' }, () => {
    const p = perimeter();
    // 150 km wide; the south edge runs along a parallel 0.2 km south of the site.
    const south = SITE.lat - 0.2 / 111.195;
    const [w, e] = [SITE.lon - 0.823, SITE.lon + 0.823];
    const polygon = [[w, south], [e, south], [e, SITE.lat + 0.5], [w, SITE.lat + 0.5]];
    assert.equal(p.covers(product('FF', 'W', { polygon })), true);
});

test('floors keep the tier text and say when something was observed', () => {
    const f = floorsOf([product('TO', 'W', { tornadoDetection: 'OBSERVED', tornadoDamageThreat: 'CONSIDERABLE', event: 'Tornado Warning' })]).convective;
    assert.deepEqual([f.tier, f.observed, f.event], ['CONSIDERABLE', true, 'Tornado Warning']);
    const g = floorsOf([product('SV', 'W', { windThreat: 'RADAR INDICATED' })]).convective;
    assert.deepEqual([g.tier, g.observed], [null, false]);
    const ev = perimeter({ nws: [product('TO', 'W', { tornadoDetection: 'OBSERVED' })] }, { state: freshState() }).evaluate();
    assert.equal(hazardOf(ev, 'convective').certainty, 'OBSERVED');
});
