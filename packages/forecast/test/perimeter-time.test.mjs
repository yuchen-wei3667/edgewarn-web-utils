/** Freshness limits, clocks and hysteresis. Every time is epoch ms, so results must not depend on the local zone. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshState, HAZARDS, resumeOrFresh } from '../dist/index.js';
import { exact, field, hazardOf, MIN, offset, perimeter, policy, product, ringAround, rrfsFrame, SITE, square, storm, T0 } from './helpers/scene.mjs';

const HERE = [SITE.lat, SITE.lon];
const near = (km, extra = {}) => {
    const [lat, lon] = offset(HERE, km, 0);
    return { lat, lon, time: T0, ...extra };
};

// ---- Freshness -----------------------------------------------------------------------------------------------------

test('each feed is fresh up to and including its limit', () => {
    // Limits as documented in thresholds.ts, in seconds, with a hazard each feed is critical or optional for.
    const limits = {
        storm_objects: [6 * 60, 'convective', 'STALE'],
        mrms: [6 * 60, 'nuisance', 'STALE'],
        glm: [3 * 60, 'lightning', 'STALE'],
        ffg: [24 * 3600, 'flash_flood', 'STALE'],
        rrfs: [4 * 3600, 'initiation', 'STALE'],
        probsevere: [6 * 60, 'convective', 'PARTIAL'],
        stormprob: [4 * 60, 'convective', 'PARTIAL'],
        lsr: [10 * 60, 'convective', 'PARTIAL'],
        spc_reports: [15 * 60, 'convective', 'PARTIAL'],
        surface_obs: [15 * 60, 'convective', 'PARTIAL'],
        flash: [30 * 60, 'flash_flood', 'PARTIAL'],
        usgs: [2 * 3600, 'flash_flood', 'PARTIAL'],
        nwps: [24 * 3600, 'flash_flood', 'PARTIAL'],
        abi: [15 * 60, 'initiation', 'PARTIAL'],
    };
    for (const [feed, [limit, hazard, beyond]] of Object.entries(limits)) {
        assert.equal(perimeter({ ages: { [feed]: limit } }).feedStatus(hazard), 'FRESH', `${feed} at its limit`);
        assert.equal(perimeter({ ages: { [feed]: limit + 1 } }).feedStatus(hazard), beyond, `${feed} past it`);
        assert.equal(perimeter({ ages: { [feed]: NaN } }).feedStatus(hazard), beyond, `${feed} of unknown age`);
    }
});

test('ABI is expected only while the sun is up at the site', () => {
    const status = (lat, lon, ms) => perimeter({ ages: { abi: 3600 } }, { site: { ...SITE, lat, lon }, cycleTime: ms }).feedStatus('initiation');
    const equinox = Date.UTC(2026, 2, 20);
    const H = 3_600_000;
    assert.equal(status(0, 0, equinox + 12 * H), 'PARTIAL', 'noon on the equator');
    assert.equal(status(0, 0, equinox), 'FRESH', 'midnight');
    assert.equal(status(0, 179.95, equinox), 'PARTIAL', '00 UTC is noon at the dateline, from the west');
    assert.equal(status(0, -179.95, equinox), 'PARTIAL', 'and from the east');
    // Zenith 85° is 20 minutes after an equatorial equinox sunrise near 06 UTC; the solar model is good to ~1° (4 min).
    assert.equal(status(0, 0, equinox + 6 * H), 'FRESH');
    assert.equal(status(0, 0, equinox + 6 * H + 45 * MIN), 'PARTIAL');
    assert.equal(status(69.6, 18.9, Date.UTC(2026, 11, 21, 11)), 'FRESH', 'polar night in Tromsø');
    assert.equal(status(69.6, 18.9, Date.UTC(2026, 5, 21, 23)), 'FRESH', 'the midnight sun is under 5° up');
    assert.equal(status(69.6, 18.9, Date.UTC(2026, 5, 21, 11)), 'PARTIAL');
});

test('an ABI trigger does not count at night', () => {
    const night = Date.UTC(2026, 4, 20, 6); // 01:00 CDT
    const cu = { ...near(10), btC: -1, btPrevC: 4, coolingK15: 5, btdRiseK15: 0 };
    const ripe = { mlcape: 1000, lfc_m: 500 };
    const run = (cycleTime) => perimeter({ rrfs: [rrfsFrame(cycleTime, ripe)], abi: { cumulus: [cu] } }, { cycleTime }).initiation().engineLevel;
    assert.equal(run(T0), 2);
    assert.equal(run(night), 1);
});

test('saved state resumes through exactly 60 minutes and never from the future', () => {
    const saved = { ...freshState(), cycleTimes: [T0 - 4 * MIN, T0] };
    assert.equal(resumeOrFresh(saved, T0 + 60 * MIN, policy), saved);
    assert.deepEqual(resumeOrFresh(saved, T0 + 60 * MIN + 1, policy), freshState());
    assert.equal(resumeOrFresh(saved, T0, policy), saved, 'the same cycle again');
    assert.deepEqual(resumeOrFresh(saved, T0 - 1, policy), freshState(), 'a clock set back, or a replay');
    assert.deepEqual(resumeOrFresh({ ...freshState() }, T0, policy), freshState());
    assert.deepEqual(resumeOrFresh(undefined, T0, policy), freshState());
});

test('reports and gusts confirm for 30 minutes from their valid time', () => {
    const s = storm('a', { east: 0 });
    const run = (minutesAgo) =>
        perimeter({ objects: [s], lsrs: [{ ...near(0), time: T0 - minutesAgo * MIN, type: 'hail', magnitude: 1 }] }, { policy: exact }).convective()[0].engineLevel;
    assert.equal(run(30), 3);
    assert.equal(run(30 + 1 / 60), 0);
    const gust = (ms) => perimeter({ objects: [s], gusts: [{ ...near(0), time: T0 - ms, gustKt: 60, stationId: 'K' }] }, { policy: exact }).convective()[0].engineLevel;
    assert.equal(gust(30 * MIN), 3);
    assert.equal(gust(30 * MIN + 1), 0);
});

test('the latest confirmation is the one quoted', () => {
    const lsrs = [3, 1, 2].map((size, i) => ({ ...near(0), time: T0 - [20, 5, 12][i] * MIN, type: 'hail', magnitude: size }));
    const [r] = perimeter({ objects: [storm('a', { east: 0 })], lsrs }, { policy: exact }).convective();
    assert.equal(r.drivers.at(-1).value, 'hail LSR 1');
});

test('a gauge reading counts for two hours', () => {
    const site = { ...SITE, gaugeIds: ['G'] };
    const run = (ms) =>
        perimeter({ gauges: { G: { id: 'G', validTime: T0 - ms, stagesFt: [20], categoriesFt: { action: 10, minor: null, moderate: null, major: null }, forecastMaxFt12h: null, reRiseWithin12h: false } } }, { site }).flashFlood()[0].engineLevel;
    assert.equal(run(120 * MIN), 2);
    assert.equal(run(120 * MIN + 1), 0);
});

test('a product ends at its expiry, and CAN, EXP and UPG end it early', () => {
    const run = (products, cycleTime = T0) => perimeter({ nws: products }, { cycleTime }).nwsFloor()[0].convective?.level;
    const tor = product('TO', 'W', { expires: T0 + 5 * MIN });
    assert.equal(run([tor], T0 + 5 * MIN - 1), 4);
    assert.equal(run([tor], T0 + 5 * MIN), undefined);
    for (const action of ['CAN', 'EXP', 'UPG']) assert.equal(run([tor, { ...tor, action }]), undefined, action);
    assert.equal(run([tor, { ...tor, action: 'EXT', expires: T0 + 60 * MIN }], T0 + 30 * MIN), 4, 'extended');
    assert.equal(run([tor, { ...tor, action: 'CON', polygon: ringAround(offset(HERE, 60, 0), square(5)) }]), undefined, 'a later polygon replaces the first');
    const other = product('SV', 'W');
    assert.equal(run([tor, other, { ...tor, action: 'CAN' }]), 3, 'other products stay');
});

test('with CAP stale, products in force run on to their own expiry', () => {
    const tor = product('TO', 'W', { expires: T0 + 10 * MIN });
    const state = { ...freshState(), nwsActive: { [tor.key]: tor } };
    const run = (min) => perimeter({ ages: { cap: 241 } }, { state, cycleTime: T0 + min * MIN }).nwsFloor()[0].convective?.level;
    assert.equal(run(9), 4);
    assert.equal(run(10), undefined);
    assert.equal(perimeter({}, { state }).nwsFloor()[0].convective, undefined, 'a fresh CAP without it ends it');
});

// ---- Fusing: a scripted engine result per cycle ----------------------------------------------------------------------

const quiet = (hazard) => ({ hazard, level: 0, engineLevel: 0, source: [], etaMin: null, pSite: null, pObject: null, pField: null, urgency: null, certainty: null, nwsTier: null, stormId: null, distanceMi: null, bearingDeg: null, drivers: [], allClearTime: null, partial: false, tags: [] });

/** Runs one hazard through [minute, engineLevel, {certainty, floor, coneExit}] cycles; returns the shown level at each. */
function timeline(hazard, steps, state = freshState()) {
    const shown = [];
    for (const [min, engineLevel, { certainty = engineLevel ? 'RADAR-INDICATED' : null, floor, coneExit } = {}] of steps) {
        const p = perimeter({}, { state, cycleTime: T0 + min * MIN });
        const floors = floor ? { [hazard]: { level: floor, product: 'k', event: 'e', tier: null, observed: false } } : {};
        const out = p.fuse(HAZARDS.map((h) => (h === hazard ? { ...quiet(h), level: engineLevel, engineLevel, certainty } : quiet(h))), floors, coneExit ? [{ coneExit }] : []);
        shown.push(hazardOf(out, hazard).level);
        state = out.next;
    }
    return shown;
}

test('L1 and L2 upgrades need two consecutive cycles, at most 180 s apart', () => {
    assert.deepEqual(timeline('nuisance', [[0, 2], [2, 2]]), [0, 2]);
    assert.deepEqual(timeline('nuisance', [[0, 2], [3, 2]]), [0, 2], '180 s');
    assert.deepEqual(timeline('nuisance', [[0, 2], [3 + 1 / 60, 2], [5, 2]]), [0, 0, 2], '181 s starts over');
    assert.deepEqual(timeline('nuisance', [[0, 1], [2, 0], [4, 1], [6, 1]]), [0, 0, 0, 1], 'a clear cycle starts over');
    assert.deepEqual(timeline('nuisance', [[0, 1], [0, 1], [2, 1]]), [0, 0, 1], 'one cycle evaluated twice is one cycle');
});

test('an upgrade shows the level that both cycles support', () => {
    assert.deepEqual(timeline('nuisance', [[0, 1], [2, 2], [4, 2], [6, 2]]), [0, 1, 1, 2]);
    assert.deepEqual(timeline('nuisance', [[0, 2], [2, 1]]), [0, 1]);
});

test('L3 and observed threats show at once', () => {
    assert.deepEqual(timeline('convective', [[0, 3]]), [3]);
    assert.deepEqual(timeline('lightning', [[0, 2, { certainty: 'OBSERVED' }]]), [2]);
    assert.deepEqual(timeline('lightning', [[0, 2]]), [0], 'radar-indicated waits');
});

test('a floor shows at once, whatever the engine says below it', () => {
    for (const floor of [1, 2, 3, 4]) assert.deepEqual(timeline('convective', [[0, 0, { floor }]]), [floor]);
    assert.deepEqual(timeline('convective', [[0, 2, { floor: 3 }]]), [3]);
});

test('a floor also shows at once while a higher engine level is pending', { todo: 'BUG PointPerimeter.ts:944-965 — with an L1 watch and a first-cycle L2 engine result the hazard shows L0; the watch alone would show L1' }, () => {
    assert.deepEqual(timeline('convective', [[0, 2, { floor: 1 }], [2, 2, { floor: 1 }]]), [1, 2]);
});

test('stale input: a level is held for 60 minutes, then unknown; a known level returns at once', () => {
    assert.deepEqual(timeline('convective', [[0, 3], [2, null], [62, null], [62 + 1 / 60, null], [64, 1]]), [3, 3, 3, null, 1]);
    assert.deepEqual(timeline('convective', [[0, 0], [2, null], [4, 2]]), [0, null, 2], 'L0 is not held');
    assert.deepEqual(timeline('convective', [[0, 3], [40, null], [42, 3], [44, null], [100, null]]), [3, 3, 3, 3, 3], 'a good cycle restarts the clock');
});

test('stale input under a floor shows the higher of the two', () => {
    assert.deepEqual(timeline('convective', [[0, null, { floor: 1 }]]), [1]);
    assert.deepEqual(timeline('convective', [[0, 3], [2, null, { floor: 1 }], [4, null, { floor: 4 }]]), [3, 3, 4]);
});

test('forecast hazards step down after 20 minutes below', () => {
    assert.deepEqual(timeline('initiation', [[0, 1], [2, 1], [4, 0], [23, 0], [24, 0]]), [0, 1, 1, 1, 0]);
    assert.deepEqual(timeline('initiation', [[0, 1], [2, 1], [4, 0], [20, 1], [22, 0], [40, 0], [42, 0]]), [0, 1, 1, 1, 1, 1, 0], 'a return restarts the clock');
});

test('convective steps down 10 minutes after the last storm left the cone', () => {
    const left = { a: T0 + 2 * MIN, b: T0 + 4 * MIN };
    assert.deepEqual(timeline('convective', [[0, 3], [13, 0, { coneExit: left }], [14, 0, { coneExit: left }]]), [3, 3, 0]);
    assert.deepEqual(timeline('convective', [[0, 3], [30, 0, { coneExit: { ...left, c: 0 } }]]), [3, 3], 'one is still in it');
    assert.deepEqual(timeline('convective', [[0, 3], [2, 0], [21, 0], [22, 0]]), [3, 3, 3, 0], 'no storm to track: the 20-min hold');
});

test('the cone clock starts when a storm leaves, and is forgotten after an hour', () => {
    let state = freshState();
    const step = (min, east) => {
        const objects = east === null ? [] : [storm('a', { east })];
        const [, delta] = perimeter({ objects }, { state, cycleTime: T0 + min * MIN, policy: exact }).convective();
        state = { ...state, ...delta };
        return state.coneExit;
    };
    assert.deepEqual(step(0, 10), { 'root-a': 0 }, 'inside the polygon + 10 km');
    assert.deepEqual(step(2, 30), { 'root-a': T0 + 2 * MIN });
    assert.deepEqual(step(4, null), { 'root-a': T0 + 2 * MIN }, 'a vanished storm keeps its exit time');
    assert.deepEqual(step(6, 10), { 'root-a': 0 }, 'back in');
    assert.deepEqual(step(8, null), { 'root-a': T0 + 8 * MIN });
    assert.deepEqual(step(68, null), { 'root-a': T0 + 8 * MIN });
    assert.deepEqual(step(68 + 1 / 60, null), {});
});

test('the site takes its worst known hazard; unknown matters only when nothing is known to be wrong', () => {
    const site = (levels, eta = {}) => {
        const p = perimeter({}, { state: { ...freshState(), shown: levels } });
        const { threat } = p.fuse(HAZARDS.map((h) => ({ ...quiet(h), engineLevel: levels[h] ?? 0, etaMin: eta[h] ?? null })), {}, []);
        return [threat.siteLevel, threat.lead];
    };
    assert.deepEqual(site({}), [0, null]);
    assert.deepEqual(site({ nuisance: 1, lightning: 2 }), [2, 'lightning']);
    assert.deepEqual(site({ nuisance: 2, lightning: 2 }, { nuisance: 10 }), [2, 'nuisance'], 'a known time beats none');
    assert.deepEqual(site({ nuisance: 2, lightning: 2 }, { nuisance: 10, lightning: 5 }), [2, 'lightning'], 'the earlier');
    assert.deepEqual(site({ nuisance: 2, lightning: 2 }), [2, 'lightning'], 'then the fixed order');
    const allStale = perimeter().fuse(HAZARDS.map((h) => ({ ...quiet(h), engineLevel: null })), {}, []).threat;
    assert.deepEqual([allStale.siteLevel, allStale.lead], [null, null]);
});

test('evaluating does not change the state it was given, and the next state is plain JSON', () => {
    const state = { ...freshState(), cycleTimes: [T0 - 6 * MIN, T0 - 4 * MIN, T0 - 2 * MIN], shown: { lightning: 3 }, lightningLastLe10: T0 - 5 * MIN };
    const copy = structuredClone(state);
    const { next } = perimeter({ glm: [near(5)], nws: [product('TO', 'W')], objects: [storm('a', { east: 0 })] }, { state }).evaluate();
    assert.deepEqual(state, copy);
    assert.deepEqual(JSON.parse(JSON.stringify(next)), next);
    assert.deepEqual(next.cycleTimes, [T0 - 4 * MIN, T0 - 2 * MIN, T0], 'only the cycles persistence needs');
});

// ---- Lightning all-clear -----------------------------------------------------------------------------------------------

test('the all-clear waits 30 minutes from the last strike or from fresh data, whichever is later', () => {
    const run = (last, fresh) => perimeter({}, { state: { ...freshState(), cycleTimes: [T0 - 2 * MIN], lightningLastLe10: T0 - last * MIN, lightningFreshSince: T0 - fresh * MIN } }).lightning()[0];
    assert.equal(run(30, 30).engineLevel, 0);
    for (const [last, fresh, left] of [[29, 40, 1], [40, 29, 1], [10, 5, 25]]) {
        const r = run(last, fresh);
        assert.equal(r.engineLevel, 3);
        assert.equal(r.allClearTime, T0 + left * MIN);
    }
});

test('no all-clear when nothing watched for the 30 minutes', { todo: 'BUG PointPerimeter.ts:480 — lightningFreshSince survives a gap in cycles (tab asleep), so state resumed 35 min after a strike gives the all-clear on its first cycle' }, () => {
    const strike = perimeter({ glm: [near(5)] }).evaluate();
    const wake = T0 + 35 * MIN;
    const state = resumeOrFresh(strike.next, wake, policy);
    assert.equal(state, strike.next, 'the state is recent enough to resume');
    assert.equal(hazardOf(perimeter({}, { state, cycleTime: wake }).evaluate(), 'lightning').level, 3);
});

// ---- Flood clearing ----------------------------------------------------------------------------------------------------

const CATEGORIES = { action: 10, minor: 12, moderate: 15, major: 18 };
const gauge = (stagesFt, over = {}) => ({ G: { id: 'G', validTime: T0 + 60 * MIN, stagesFt, categoriesFt: CATEGORIES, forecastMaxFt12h: null, reRiseWithin12h: false, ...over } });
const drySky = { spr_mean6: field(0), qpe_ffg_ref_1h: field(0.1), qpe_ffg_ref_3h: field(0.1), qpe_ffg_ref_6h: field(0.1) };
const held = (level, over = {}) => ({ ...freshState(), floodClear: { heldLevel: level, musBelowRuns: 0, lastMus: null, lastFlashRun: null, rainClearSince: null, ...over } });
const floodAt = (min, state, parts = {}, site = SITE) => {
    const [r, delta] = perimeter({ fields: drySky, ...parts }, { site, state, cycleTime: T0 + min * MIN }).flashFlood();
    return { level: r.engineLevel, state: { ...state, ...delta }, waiting: r.drivers.some((d) => d.name === 'clear_wait') };
};

test('a flood level drops after 30 minutes of light rain', () => {
    let s = floodAt(0, held(2));
    assert.deepEqual([s.level, s.waiting], [2, true]);
    s = floodAt(29, s.state);
    assert.equal(s.level, 2);
    s = floodAt(30, s.state);
    assert.deepEqual([s.level, s.waiting], [0, false]);
});

test('rain above 2.54 mm/h, a ratio of 0.5 or missing data restarts the 30 minutes', () => {
    for (const [name, fields] of Object.entries({
        rain: { ...drySky, spr_mean6: field(3) },
        ratio: { ...drySky, qpe_ffg_ref_6h: field(0.5) },
        'missing rain': { ...drySky, spr_mean6: field(NaN) },
        'missing ratio': { ...drySky, qpe_ffg_ref_3h: field(NaN) },
    })) {
        let s = floodAt(0, held(2));
        s = floodAt(20, s.state, { fields });
        assert.equal(s.state.floodClear.rainClearSince, null, name);
        s = floodAt(22, s.state);
        assert.equal(floodAt(30, s.state).level, 2, name);
        assert.equal(floodAt(52, s.state).level, 0, name);
    }
});

test('streamflow clears after three model runs below 1 and falling', () => {
    const site = { ...SITE, reachId: 'r', reachGeometry: { basin: ringAround(HERE, square(5)), channel: [[SITE.lon, SITE.lat]] } };
    const run = (state, min, mus, runMin) => floodAt(min, state, { fields: { ...drySky, flash_mus: field(mus) }, fieldAgesS: { flash_mus: (min - runMin) * 60 } }, site);
    const start = held(2, { rainClearSince: T0 - 60 * MIN });
    const play = (steps) => {
        let s = { state: start };
        const out = [];
        for (const step of steps) {
            s = run(s.state, ...step);
            out.push(s.level);
        }
        return out;
    };
    assert.deepEqual(play([[0, 0.9, 0], [10, 0.7, 10], [20, 0.5, 20]]), [2, 2, 0]);
    assert.deepEqual(play([[0, 0.9, 0], [2, 0.9, 0], [4, 0.9, 0], [10, 0.7, 10]]), [2, 2, 2, 2], 'one run seen three times is one run');
    assert.deepEqual(play([[0, 0.5, 0], [10, 0.7, 10], [20, 0.6, 20], [30, 0.5, 30], [40, 0.4, 40]]), [2, 2, 2, 2, 0], 'a rise starts over');
});

test('a gauge clears half a foot under action stage after falling twice', () => {
    const site = { ...SITE, gaugeIds: ['G'] };
    const start = held(2, { rainClearSince: T0 - 60 * MIN });
    const run = (stages, over) => floodAt(0, start, { gauges: gauge(stages, { validTime: T0, ...over }) }, site).level;
    assert.equal(run([10, 9.7, 9.4]), 0);
    assert.equal(run([10, 9.7, 9.5]), 2, 'exactly half a foot under');
    assert.equal(run([9.4, 9.4, 9.3]), 2, 'fell once');
    assert.equal(run([9.5, 9.4]), 2, 'too short to tell');
    assert.equal(run([10, 9.7, 9.4], { reRiseWithin12h: true }), 2);
    assert.equal(run([30, 30], { categoriesFt: { action: null, minor: null, moderate: null, major: null } }), 0, 'no action stage to clear');
});

test('losing the gauge feed does not clear a gauge flood', { todo: 'BUG PointPerimeter.ts:657 — stale gauges are left out, and every() over none is true, so an L4 major-stage flood drops to L0 when USGS goes stale' }, () => {
    const site = { ...SITE, floodplain: true, gaugeIds: ['G'] };
    let state = freshState();
    for (let min = 0; min <= 30; min += 2) {
        const s = floodAt(min, state, { gauges: gauge([18, 18.5, 19]) }, site);
        assert.equal(s.level, 4, `+${min} min`);
        state = s.state;
    }
    assert.equal(floodAt(32, state, { gauges: gauge([18, 18.5, 19]), ages: { usgs: 7201 } }, site).level, 4);
});

test('rain that nobody measured is not 30 minutes of light rain', { todo: 'BUG PointPerimeter.ts:605, 653 — a stale MRMS cycle returns no delta, so rainClearSince runs on through the outage (lightning resets its clock for this)' }, () => {
    let s = floodAt(0, held(2));
    for (let min = 2; min < 30; min += 2) s = floodAt(min, s.state, { ages: { mrms: 3600 } });
    assert.equal(floodAt(30, s.state).level, 2);
});
