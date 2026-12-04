import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PointPerimeter,
    contextFromArrays,
    freshState,
    resumeOrFresh,
    validatePolicy,
    f16round,
    f16bits,
    F16_TABLE,
    F16_MISSING,
    THRESHOLDS,
} from '../dist/index.js';

const LAT = 35;
const LON = -97.5;
const T0 = Date.UTC(2026, 4, 20, 21, 0); // late afternoon CDT: daytime
const GRID = { lat0: 36, lon0: -98.5, dLat: -0.01, dLon: 0.01, rows: 200, cols: 200 };
const N = GRID.rows * GRID.cols;
const KM_LAT = 111.2;
const KM_LON = 111.2 * Math.cos((LAT * Math.PI) / 180);
const policy = validatePolicy();

const SITE = {
    siteId: 's1',
    lat: LAT,
    lon: LON,
    coreMi: 10,
    ugc: ['OKC109', 'OKZ025'],
    rfc: 'ABRFC',
    reachId: null,
    reachGeometry: null,
    floodplain: false,
    gaugeIds: [],
    city100kKm: 10,
};

/** A point `east`, `north` km from the site as [lat, lon]. */
const at = (east, north) => [LAT + north / KM_LAT, LON + east / KM_LON];

/** A grid filled with `base`, set to `value` within `radiusKm` of the point (east, north) km from the site. */
function grid(base, spots = []) {
    const out = new Float32Array(N).fill(base);
    for (let r = 0; r < GRID.rows; r++)
        for (let c = 0; c < GRID.cols; c++) {
            const lat = GRID.lat0 + r * GRID.dLat;
            const lon = GRID.lon0 + c * GRID.dLon;
            const x = (lon - LON) * KM_LON;
            const y = (lat - LAT) * KM_LAT;
            for (const s of spots) if (Math.hypot(x - s.east, y - s.north) <= s.radiusKm) out[r * GRID.cols + c] = s.value;
        }
    return out;
}

/** An RRFS frame with no instability: initiation known and clear. */
const calmRrfs = [{ validTime: T0, fields: { mlcape: grid(0), mucape: grid(0), lfc_m: grid(NaN), pbl_m: grid(1000), conv10m: grid(0), wbz_km_agl: grid(3) } }];

/** A square storm of half-width `halfKm` centred (east, north) km from the site, moving east at `uMs`. */
function storm(id, east, north, uMs, halfKm = 5) {
    const ring = [
        [-halfKm, -halfKm],
        [halfKm, -halfKm],
        [halfKm, halfKm],
        [-halfKm, halfKm],
    ].map(([dx, dy]) => {
        const [lat, lon] = at(east + dx, north + dy);
        return [lon, lat];
    });
    const [lat, lon] = at(east, north);
    const track = [-4, -2, 0].map((m) => {
        const [tl, tn] = at(east + (uMs * 60 * m) / 1000, north);
        return { time: T0 + m * 60000, lat: tl, lon: tn };
    });
    return { id, lineageRoot: `root-${id}`, lat, lon, polygon: ring, uMs, vMs: 0, track };
}

function ctxAt(cycleTime, parts = {}) {
    return contextFromArrays({ cycleTime, grid: GRID, rrfs: calmRrfs.map((f) => ({ ...f, validTime: cycleTime })), sites: [SITE], ...parts });
}

const run = (ctx, state = freshState(), site = SITE) => new PointPerimeter(site, ctx, state, policy).evaluate();
const hazard = (ev, name) => ev.threat.hazards.find((h) => h.hazard === name);

test('float16 rounding matches the board (section I)', () => {
    assert.equal(f16round(29), 29);
    assert.equal(f16round(35), 35);
    assert.equal(f16round(2.54), 2.5390625);
    assert.equal(f16round(7.62), 7.62109375);
    assert.equal(f16round(273.15), 273.25);
    assert.equal(f16round(65519), 65504);
    assert.equal(f16round(65520), Infinity);
    assert.equal(f16round(2.5 * 2 ** -24), 2 * 2 ** -24, 'ties go to even in the subnormal range');
    for (const v of [0, 1e-5, 0.5, 0.75, 1, 10, 29, 50, 7.62, -3.25]) assert.equal(F16_TABLE[f16bits(v)], f16round(v));
    assert.equal(f16bits(NaN), F16_MISSING);
    assert.ok(Number.isNaN(F16_TABLE[F16_MISSING]));
});

test('validatePolicy rounds field thresholds once and lists every failure', () => {
    assert.equal(policy.rainHeavyMmH, 7.62109375);
    assert.equal(policy.p1, 0.1);
    assert.ok(Object.isFrozen(policy));
    assert.equal(THRESHOLDS.rainHeavyMmH.v, 7.62);
    assert.throws(() => validatePolicy({ p1: 0.5, ringL2Mi: 9, nope: 1 }), (err) => {
        assert.match(err.message, /p1 must be < p2/);
        assert.match(err.message, /ringL3Mi must be < ringL2Mi/);
        assert.match(err.message, /unknown threshold nope/);
        return true;
    });
    assert.throws(() => validatePolicy({ prng: 'mulberry32' }), /prng must be/);
    assert.throws(() => validatePolicy({ tieOrder: ['convective'] }), /tieOrder/);
});

test('clear site: every hazard known and L0', () => {
    const ev = run(ctxAt(T0));
    assert.equal(ev.threat.siteLevel, 0);
    assert.deepEqual(
        ev.threat.hazards.map((h) => h.level),
        [0, 0, 0, 0, 0],
    );
    assert.equal(ev.records.length, 5);
    assert.match(ev.records[0].thresholdsHash, /^[0-9a-f]{8}$/);
});

test('convective L2 from an approaching hail object needs two consecutive cycles', () => {
    const parts = (t) => ({
        objects: [storm('a', -20 + (15 * 60 * (t - T0)) / 60000 / 1000, 0, 15)],
        fields: { mesh: grid(0, [{ east: -20 + (0.9 * (t - T0)) / 60000, north: 0, radiusKm: 4, value: 40 }]) },
        probSevere: { a: { hail: 0.9, wind: 0.2, tornado: 0.01, any: 0.9 } },
    });
    const first = run(ctxAt(T0, parts(T0)));
    const c1 = hazard(first, 'convective');
    assert.equal(c1.engineLevel, 2);
    assert.equal(c1.level, 0, 'first cycle only starts the upgrade counter');
    assert.equal(first.next.pendingUpgrade.convective.cycles, 1);
    assert.ok(c1.pObject > 0.8);
    assert.ok(c1.etaMin > 5 && c1.etaMin < 25, `eta ${c1.etaMin}`);

    const t1 = T0 + 120000;
    const second = run(ctxAt(t1, parts(t1)), first.next);
    const c2 = hazard(second, 'convective');
    assert.equal(c2.level, 2);
    assert.equal(c2.certainty, 'RADAR-INDICATED');
    assert.equal(c2.stormId, 'a');
    assert.deepEqual(c2.source, ['EdgeWARN']);
    assert.equal(second.next.coneExit['root-a'], 0, 'lineage marked in the cone');

    const gap = T0 + 600000;
    const late = run(ctxAt(gap, parts(gap)), first.next);
    assert.equal(hazard(late, 'convective').level, 0, 'a gap over maxCycleGapS restarts persistence');
});

test('a confirmed tornado with P_hit ≥ 30% and ETA ≤ 20 min is L4 at once', () => {
    const [lat, lon] = at(-6, 0);
    const ev = run(
        ctxAt(T0, {
            objects: [storm('t', -8, 0, 15)],
            fields: { azshear_track: grid(0, [{ east: -8, north: 0, radiusKm: 2, value: 15 }]) },
            probSevere: { t: { hail: 0.3, wind: 0.3, tornado: 0.6, any: 0.8 } },
            lsrs: [{ lat, lon, time: T0 - 5 * 60000, type: 'tornado', magnitude: null }],
        }),
    );
    const c = hazard(ev, 'convective');
    assert.equal(c.level, 4);
    assert.equal(c.certainty, 'OBSERVED');
    assert.equal(c.urgency, 'Immediate');
    assert.equal(ev.threat.siteLevel, 4);
    assert.equal(ev.threat.lead, 'convective');
});

test('lightning: L3 within 10 mi + u with the shelter tag, then the 30-min all-clear', () => {
    const [lat, lon] = at(8, 0);
    const first = run(ctxAt(T0, { glm: [{ lat, lon, time: T0 }] }));
    const l = hazard(first, 'lightning');
    assert.equal(l.level, 3);
    assert.deepEqual(l.tags, ['shelter_must_be_complete']);
    assert.equal(l.allClearTime, T0 + 30 * 60000);
    assert.equal(first.threat.lead, 'lightning');

    let state = first.next;
    for (let m = 2; m <= 28; m += 2) {
        const ev = run(ctxAt(T0 + m * 60000), state);
        assert.equal(hazard(ev, 'lightning').level, 3, `still waiting at +${m} min`);
        state = ev.next;
    }
    const clear = run(ctxAt(T0 + 30 * 60000), state);
    assert.equal(hazard(clear, 'lightning').level, 0);
    assert.equal(clear.next.lightningLastLe10, null);
});

test('lightning: an element 10–15 mi out is L2, and a stale GLM feed restarts the all-clear clock', () => {
    const [lat, lon] = at(0, 24);
    assert.equal(hazard(run(ctxAt(T0, { glm: [{ lat, lon, time: T0 }] })), 'lightning').engineLevel, 2);

    const [nlat, nlon] = at(3, 0);
    let state = run(ctxAt(T0, { glm: [{ lat: nlat, lon: nlon, time: T0 }] })).next;
    state = run(ctxAt(T0 + 10 * 60000, { ages: { glm: 600 } }), state).next;
    assert.equal(state.lightningFreshSince, null);
    state = run(ctxAt(T0 + 12 * 60000), state).next;
    const ev = run(ctxAt(T0 + 31 * 60000), state);
    assert.equal(hazard(ev, 'lightning').level, 3, 'GLM fresh only since +12 min, so no all-clear yet');
});

test('stale input: a non-zero level is held, L0 goes UNKNOWN, and the site follows the unknown rule', () => {
    const [lat, lon] = at(5, 0);
    const lit = run(ctxAt(T0, { glm: [{ lat, lon, time: T0 }] }));
    const held = run(ctxAt(T0 + 120000, { ages: { glm: 600 } }), lit.next);
    const l = hazard(held, 'lightning');
    assert.equal(l.engineLevel, null);
    assert.equal(l.level, 3, 'held');
    assert.equal(held.threat.siteLevel, 3);

    const expired = run(ctxAt(T0 + 63 * 60000, { ages: { glm: 600 } }), held.next);
    assert.equal(hazard(expired, 'lightning').level, null, 'past maxStaleHoldMin');
    assert.equal(expired.threat.siteLevel, null, 'max known is L0 and lightning is UNKNOWN');

    const coldStale = run(ctxAt(T0, { ages: { glm: 600 } }));
    assert.equal(hazard(coldStale, 'lightning').level, null);
    assert.equal(coldStale.threat.siteLevel, null);
});

test('NWS floor: a TOR polygon over the site is L4 at once and survives a stale CAP poll', () => {
    const ring = [
        [-10, -10],
        [10, -10],
        [10, 10],
        [-10, 10],
    ].map(([e, n]) => {
        const [lat, lon] = at(e, n);
        return [lon, lat];
    });
    const tor = {
        key: 'KOUN.TO.W.0042',
        event: 'Tornado Warning',
        phen: 'TO',
        sig: 'W',
        action: 'NEW',
        expires: T0 + 30 * 60000,
        polygon: ring,
        ugc: ['OKC109'],
        tornadoDetection: 'RADAR INDICATED',
        tornadoDamageThreat: 'CONSIDERABLE',
        thunderstormDamageThreat: null,
        flashFloodDetection: null,
        flashFloodDamageThreat: null,
        hailThreat: null,
        windThreat: null,
        maxWindGustMph: null,
        maxHailSizeIn: null,
    };
    const ev = run(ctxAt(T0, { nws: [tor] }));
    const c = hazard(ev, 'convective');
    assert.equal(c.engineLevel, 0);
    assert.equal(c.level, 4);
    assert.deepEqual(c.source, ['NWS']);
    assert.equal(c.nwsTier, 'CONSIDERABLE');
    assert.ok(ev.next.nwsActive[tor.key]);

    const stale = run(ctxAt(T0 + 120000, { ages: { cap: 900 } }), ev.next);
    assert.equal(hazard(stale, 'convective').level, 4);

    const outside = run(ctxAt(T0, { nws: [{ ...tor, polygon: ring.map(([lo, la]) => [lo + 1, la]) }] }));
    assert.equal(hazard(outside, 'convective').level, 0, 'polygon test, not the UGC list');

    const cancelled = run(ctxAt(T0 + 120000, { nws: [tor, { ...tor, action: 'CAN' }] }), ev.next);
    const after = hazard(cancelled, 'convective');
    assert.equal(after.level, 4, 'CAN removes the floor but never forces Clear');
});

test('flash flood: QPE/FFG ≥ 0.75 is L2 after two cycles, and ignored alone in a masked RFC', () => {
    const fields = { qpe_ffg_ref_1h: grid(0.8), qpe_ffg_ref_3h: grid(0.4), qpe_ffg_ref_6h: grid(0.3) };
    const first = run(ctxAt(T0, { fields }));
    assert.equal(hazard(first, 'flash_flood').engineLevel, 2);
    const second = run(ctxAt(T0 + 120000, { fields }), first.next);
    assert.equal(hazard(second, 'flash_flood').level, 2);

    const masked = run(ctxAt(T0, { fields }), freshState(), { ...SITE, rfc: 'CBRFC' });
    assert.equal(hazard(masked, 'flash_flood').engineLevel, 0);
    const westOfCrest = { ...SITE, rfc: 'NWRFC', lon: -122 };
    assert.equal(new PointPerimeter(westOfCrest, ctxAt(T0, { fields }), freshState(), policy).flashFlood()[0].engineLevel, 0);
});

test('realizations are deterministic per lineage and cycle', () => {
    const objects = [storm('a', -20, 0, 15)];
    const a = ctxAt(T0, { objects });
    const b = ctxAt(T0, { objects });
    assert.deepEqual(a.objects[0].realizations, b.objects[0].realizations);
    assert.equal(a.objects[0].realizations.length, policy.nRealizations * 4);
    const c = ctxAt(T0 + 120000, { objects });
    assert.notDeepEqual(a.objects[0].realizations, c.objects[0].realizations);
    const far = contextFromArrays({ cycleTime: T0, grid: GRID, objects: [storm('far', -400, 0, 5)], sites: [SITE] });
    assert.equal(far.objects.length, 0, 'objects outside every search zone are dropped');
});

test('resumeOrFresh discards state older than maxStaleHoldMin', () => {
    const saved = { ...freshState(), cycleTimes: [T0] };
    assert.equal(resumeOrFresh(saved, T0 + 30 * 60000, policy), saved);
    assert.deepEqual(resumeOrFresh(saved, T0 + 61 * 60000, policy), freshState());
    assert.deepEqual(resumeOrFresh(null, T0, policy), freshState());
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved, 'state is plain JSON');
});
