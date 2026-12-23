import test from 'node:test';
import assert from 'node:assert/strict';
import { context, exact, field, hazardOf, offset, perimeter, policy, SITE, square, storm, T0, vectorDistanceKm } from './helpers/scene.mjs';

const near = (actual, expected, tol, msg) =>
    assert.ok(Math.abs(actual - expected) <= tol, `${msg ?? ''} got ${actual}, want ${expected} ± ${tol}`);

/** The hail sweep of a lone storm: with no radar fields its footprint is the hull of its polygon. */
function sweepOf(spec, opts = {}) {
    const p = perimeter({ objects: [storm('a', spec)] }, opts);
    const o = p.ctx.objects[0];
    return { p, o, ...p.sweep(o, o.footprints.hail.poly) };
}
const noSpread = { policy: exact };

// ---- Motion without spread: the first whole minute at which the storm's edge is within the 2 km buffer --------------

test('sweep: arrival is distance over speed, rounded up to the 1-min step', () => {
    // Leading edge 5 km ahead of the centroid plus the 2 km buffer; 15 m/s = 0.9 km/min.
    for (const [km, ms, want] of [
        [30, 15, 26], // 23 km / 0.9 = 25.6
        [30, 30, 13], // 23 / 1.8 = 12.8
        [12, 10, 9], // 5 / 0.6 = 8.3
        [40, 9.5, 58], // 33 / 0.57 = 57.9
    ]) {
        const s = sweepOf({ east: -km, uMs: ms }, noSpread);
        assert.equal(s.pHit, 1, `${km} km at ${ms} m/s`);
        assert.equal(s.etaMin, want, `${km} km at ${ms} m/s`);
    }
});

test('sweep: u is eastward and v is northward', () => {
    assert.equal(sweepOf({ east: 0, north: -30, vMs: 15 }, noSpread).etaMin, 26, 'from the south, moving north');
    assert.equal(sweepOf({ east: 30, north: 0, uMs: -15 }, noSpread).etaMin, 26, 'from the east, moving west');
    assert.equal(sweepOf({ east: 0, north: -30, vMs: -15 }, noSpread).pHit, 0, 'moving away');
    assert.equal(sweepOf({ east: -30, north: 12, uMs: 15 }, noSpread).pHit, 0, 'passing 12 km to the north');
});

test('sweep: arrivals after the 60-minute horizon do not count', () => {
    // 10 m/s = 0.6 km/min covers 36 km in the hour; the edge starts 7 km ahead of the centroid.
    assert.equal(sweepOf({ east: -42.8, uMs: 10 }, noSpread).etaMin, 60);
    assert.deepEqual([sweepOf({ east: -43.2, uMs: 10 }, noSpread)].map(({ pHit, etaMin }) => ({ pHit, etaMin })), [{ pHit: 0, etaMin: null }]);
});

test('sweep: a stationary storm hits at once or never', () => {
    assert.deepEqual([sweepOf({ east: 0 }, noSpread)].map(({ pHit, etaMin }) => [pHit, etaMin]), [[1, 0]]);
    assert.equal(sweepOf({ east: -6.9 }, noSpread).etaMin, 0, 'edge 1.9 km away: inside the buffer');
    assert.equal(sweepOf({ east: -7.1 }, noSpread).pHit, 0, 'edge 2.1 km away for the whole hour');
});

test('sweep: a very fast wide storm arrives on time', () => {
    const wide = square(10);
    assert.equal(sweepOf({ east: -57, uMs: 100, polygon: wide }, noSpread).etaMin, 8, '(57 − 12) km at 6 km/min');
    assert.equal(sweepOf({ east: -112, uMs: 50, polygon: wide }, noSpread).etaMin, 34, '100 km at 3 km/min');
});

test('sweep: a small fast storm cannot jump over the site between steps', { todo: 'BUG PointPerimeter.ts:274-280 — covers are tested only at whole minutes, so above ~68–83 m/s a small footprint can pass between two samples (low severity: needs extreme motion)' }, () => {
    // 120 m/s = 7.2 km/min straight at the site, with a 1 km cell: covered for 5 km / 7.2 = 0.7 min near +4.5 min,
    // but 3.6 km short at +4 and 3.6 km past at +5.
    const s = sweepOf({ east: -32.4, uMs: 120, polygon: square(0.5) }, noSpread);
    assert.equal(s.pHit, 1);
    assert.ok(s.etaMin >= 4 && s.etaMin <= 5);
});

// ---- Motion with spread: checked against each drawn path -----------------------------------------------------------

/** Distance from a point to an axis-aligned square of half-width h. */
const toSquare = (x, y, h) => Math.hypot(Math.max(0, Math.abs(x) - h), Math.max(0, Math.abs(y) - h));

test('sweep: pHit is the share of drawn paths that come within the buffer', () => {
    for (const spec of [{ east: -25, uMs: 12 }, { east: -20, north: 9, uMs: 10 }, { east: 9 }, { east: 0, north: 30, vMs: -20 }]) {
        const s = sweepOf(spec);
        const [sx, sy] = [-spec.east, -(spec.north ?? 0)]; // the site as the storm sees it, to within meridian convergence
        const r = s.o.realizations;
        const n = r.length / 4;
        let [sure, possible] = [0, 0];
        const firsts = [];
        for (let i = 0; i < n; i++) {
            const at = (t) => toSquare(sx - r[i * 4] - ((spec.uMs ?? 0) * 0.06 + r[i * 4 + 2]) * t, sy - r[i * 4 + 1] - ((spec.vMs ?? 0) * 0.06 + r[i * 4 + 3]) * t, 5);
            let first = null;
            for (let t = 0; t <= 60 && first === null; t++) if (at(t) <= 1.98) first = t;
            if (first !== null) {
                sure++;
                firsts.push(first);
            }
            for (let t = 0; t <= 60; t += 0.05)
                if (at(t) <= 2.06) {
                    possible++;
                    break;
                }
        }
        const label = JSON.stringify(spec);
        assert.ok(s.pHit >= sure / n && s.pHit <= possible / n, `${label}: ${s.pHit} not in [${sure / n}, ${possible / n}]`);
        assert.ok((possible - sure) / n < 0.05, `${label}: the bracket is tight enough to mean something`);
        firsts.sort((a, b) => a - b);
        near(s.etaMin, firsts[firsts.length >> 1], 1, `${label} median first cover`);
    }
});

test('realizations have the policy spread and no bias', () => {
    const [o] = context({ objects: [storm('a', { east: -20, uMs: 10 })] }).objects;
    const n = o.realizations.length / 4;
    assert.equal(n, 500);
    // σ₀ = 2 km per axis; an exact track gets the 2.5 m/s floor = 0.15 km/min.
    [2, 2, 0.15, 0.15].forEach((sigma, k) => {
        const v = Array.from({ length: n }, (_, i) => o.realizations[i * 4 + k]);
        const mean = v.reduce((a, b) => a + b, 0) / n;
        const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
        near(mean, 0, (4 * sigma) / Math.sqrt(n), `mean of column ${k}`);
        near(sd, sigma, (4 * sigma) / Math.sqrt(2 * n), `spread of column ${k}`);
    });
});

// ---- Units and motion uncertainty ----------------------------------------------------------------------------------

test('motion is converted from m/s to km/min', () => {
    const [o] = context({ objects: [storm('a', { east: -20, uMs: 10, vMs: -5 })] }).objects;
    near(o.uKmMin, 0.6, 1e-12);
    near(o.vKmMin, -0.3, 1e-12);
});

/** σv in m/s for a storm at the site whose centroids lay at `kmEast` (oldest first), `stepS` seconds apart. */
function sigmaMs(kmEast, { stepS = 120, times, policy: p = policy } = {}) {
    const n = kmEast.length;
    const track = kmEast.map((e, i) => {
        const [lat, lon] = offset([SITE.lat, SITE.lon], e, 0);
        return { time: times?.[i] ?? T0 - (n - 1 - i) * stepS * 1000, lat, lon };
    });
    return context({ objects: [storm('a', { east: 0, track })] }, { policy: p }).objects[0].sigmaVKmMin / 0.06;
}

test('motion spread: prior without a usable track, floor for a clean one', () => {
    near(sigmaMs([]), 5.8, 1e-9, 'no track');
    near(sigmaMs([-1, 0]), 5.8, 1e-9, 'two scans');
    near(sigmaMs([-2, -1, 0]), 2.5, 1e-9, 'three scans on a line');
    near(sigmaMs([-2, -1, 0], { times: [T0, T0, T0] }), 5.8, 1e-9, 'three scans at one time carry no speed');
});

test('motion spread: a noisy track gives the least-squares slope error', () => {
    // Residuals of (0, 3, 0) km about its best line are (−1, 2, −1): SSR 6, one degree of freedom, Sxx = 2·120² s².
    near(sigmaMs([0, 3, 0]), (Math.sqrt(6 / 1) / Math.sqrt(2 * 120 ** 2)) * 1000, 1e-3);
    // Half the scan interval doubles it.
    near(sigmaMs([0, 3, 0], { stepS: 60 }), (Math.sqrt(6) / Math.sqrt(2 * 60 ** 2)) * 1000, 1e-3);
});

test('motion spread: only the last six scans are fitted', () => {
    near(sigmaMs([40, -30, -5, -4, -3, -2, -1, 0]), 2.5, 1e-6, 'an old jump is forgotten');
    assert.ok(sigmaMs([40, -30, -4, -3, -2, -1, 0]) > 5, 'a jump among the last six is not');
});

test('one missing centroid in the track does not drop a storm that is over the site', { todo: 'BUG context.ts:135-154, 229 — a NaN track point makes σv and the search radius NaN; NaN fails the reach test and the storm vanishes (convective reads a known L0)' }, () => {
    const s = storm('a', { east: 0, uMs: 5 });
    s.track[0] = { ...s.track[0], lat: NaN };
    assert.equal(context({ objects: [s] }).objects.length, 1);
});

// ---- Search zone and envelope --------------------------------------------------------------------------------------

test('the search zone is buffer + storm radius + outflow lead + travel in the hour', () => {
    // 2 + 5√2 + 10 + 0.6·60 km without spread; + 3·0.15·60 km with the σv floor.
    const bare = 2 + 5 * Math.SQRT2 + 10 + 36;
    const count = (km, p) => context({ objects: [storm('a', { east: -km, uMs: 10 })] }, { policy: p }).objects.length;
    assert.equal(count(bare - 0.05, exact), 1);
    assert.equal(count(bare + 0.05, exact), 0);
    assert.equal(count(bare + 27 - 0.05, policy), 1);
    assert.equal(count(bare + 27 + 0.05, policy), 0);
});

test('a storm kept for one site is not a candidate for another out of reach', () => {
    const far = { ...SITE, siteId: 'far', lat: 39 };
    const parts = { objects: [storm('a', { east: 0 })], sites: [SITE, far] };
    const [here, there] = [perimeter(parts), perimeter(parts, { site: far })];
    assert.equal(there.ctx.objects.length, 1, 'shared by the cycle');
    assert.equal(here.inSearchZone(here.ctx.objects[0]), true);
    assert.equal(there.inSearchZone(there.ctx.objects[0]), false);
});

test('envelopeReaches solves D − R − 3σ(t) = r for a stationary storm', () => {
    const radius = 5 * Math.SQRT2;
    for (const km of [30, 40, 43]) {
        const p = perimeter({ objects: [storm('a', { east: km })] });
        // σ(t)² = 2² + (0.15 t)², so t = √(((D − R − r)/3)² − 4) / 0.15.
        const need = (km - radius - 19.09344) / 3;
        const want = need <= 2 ? 0 : Math.ceil(Math.sqrt(need ** 2 - 4) / 0.15);
        const got = p.envelopeReaches(p.ctx.objects[0], 19.09344, 60);
        assert.equal(got, want, `${km} km`);
        if (want > 0) assert.equal(p.envelopeReaches(p.ctx.objects[0], 19.09344, want - 1), null, `${km} km, one minute less`);
    }
});

test('motionSigmaKm adds the starting error and the drift in quadrature', () => {
    const p = perimeter({ objects: [storm('a', { east: 10 })] });
    near(p.motionSigmaKm(p.ctx.objects[0], 0), 2, 1e-12);
    near(p.motionSigmaKm(p.ctx.objects[0], 10), 2.5, 1e-12, '√(2² + 1.5²)');
});

// ---- Degenerate and self-intersecting storm polygons ---------------------------------------------------------------

test('a storm polygon with no area still threatens what it lies near', () => {
    const line = [[0, -6], [0, 6]]; // a north–south line, 2 km buffer either side
    assert.equal(sweepOf({ east: -23, uMs: 15, polygon: line }, noSpread).etaMin, 24, '21 km / 0.9');
    assert.equal(sweepOf({ east: -23, north: 9, uMs: 15, polygon: line }, noSpread).pHit, 0, 'its south end passes 3 km north');
    assert.equal(sweepOf({ east: -23, uMs: 15, polygon: [[0, 0]] }, noSpread).etaMin, 24, 'a point');
    const none = sweepOf({ east: -23, uMs: 15, polygon: [] }, noSpread);
    assert.equal(none.pHit, 0, 'no polygon, no footprint');
    assert.equal(none.etaMin, null);
});

test('a self-intersecting storm polygon is swept as its hull', () => {
    // A bow-tie whose waist, not its corners, points at the site.
    const bowtie = [[-5, -5], [5, 5], [-5, 5], [5, -5]];
    assert.equal(sweepOf({ east: -30, uMs: 15, polygon: bowtie }, noSpread).etaMin, 26);
    assert.equal(sweepOf({ east: 4, polygon: bowtie }, noSpread).etaMin, 0, 'inside the open side of the bow-tie');
});

test('footprints: hail from MESH, tornado from rotation, else the 50 dBZ core, else the polygon', () => {
    const s = storm('a', { east: -20 });
    const centre = [s.lat, s.lon];
    const sources = (fields) => {
        const [o] = context({ objects: [s], fields }).objects;
        return [o.footprints.hail.source, o.footprints.tornado.source];
    };
    const blob = (value) => field(0, [{ at: centre, radiusKm: 2, value }]);
    assert.deepEqual(sources({}), ['polygon', 'polygon']);
    assert.deepEqual(sources({ refl: blob(50) }), ['core', 'core'], '50 dBZ is enough');
    assert.deepEqual(sources({ refl: blob(49.5) }), ['polygon', 'polygon']);
    assert.deepEqual(sources({ refl: blob(60), mesh: blob(29) }), ['mesh', 'core']);
    assert.deepEqual(sources({ refl: blob(60), azshear_track: blob(10) }), ['core', 'rotation']);
    const away = field(0, [{ at: offset(centre, 0, 9), radiusKm: 2, value: 60 }]);
    assert.deepEqual(sources({ refl: away }), ['polygon', 'polygon'], 'a core outside the polygon is another storm');
});

test('a footprint covers its cells to their edges', () => {
    const s = storm('a', { east: 0 });
    const oneCell = field(0, [{ at: [SITE.lat, SITE.lon], radiusKm: 0.3, value: 40 }]);
    const { minX, maxX, minY, maxY } = context({ objects: [s], fields: { mesh: oneCell } }).objects[0].footprints.hail.poly;
    // Half of 0.01° of latitude; the narrower east–west half-cell (0.455 km) must be inside it.
    const half = vectorDistanceKm([35, 0], [35.01, 0]) / 2;
    for (const edge of [-minX, maxX, -minY, maxY]) near(edge, half, 0.01);
});

// ---- The dateline ------------------------------------------------------------------------------------------------

test('a storm crossing ±180 arrives when it would anywhere else', () => {
    const site = { ...SITE, siteId: 'aleutian', lat: 52, lon: 179.95, ugc: [] };
    for (const [spec, want] of [[{ east: 30, uMs: -15 }, 26], [{ east: -30, uMs: 15 }, 26], [{ east: 3 }, 0]]) {
        const s = storm('a', { site, ...spec });
        const p = perimeter({ objects: [s] }, { site, policy: exact });
        assert.equal(p.ctx.objects.length, 1, 'within reach across the line');
        assert.equal(p.sweep(p.ctx.objects[0], p.ctx.objects[0].footprints.hail.poly).etaMin, want, `from lon ${s.lon}`);
    }
    const east = storm('b', { site, east: 30, uMs: -15 });
    assert.ok(east.lon < 0, 'the storm to the east has a negative longitude');
    const p = perimeter({ objects: [east] }, { site });
    near(p.distanceKm(east.lat, east.lon), 30, 1e-6);
    near(p.bearingDeg(east.lat, east.lon), 90, 1e-6);
    near(p.ctx.objects[0].sigmaVKmMin / 0.06, 2.5, 1e-9, 'a straight track over the line has no false scatter');
});

// ---- Attribution ---------------------------------------------------------------------------------------------------

test('groups and reports go to the storm whose padded polygon holds them', () => {
    const s = storm('a', { east: 0 });
    const at = (e, n) => {
        const [lat, lon] = offset([SITE.lat, SITE.lon], e, n);
        return { lat, lon, time: T0 };
    };
    const report = (e) => ({ ...at(e, 0), type: 'hail', magnitude: 1 });
    // Polygon edge at 5 km: + 3 km for lightning, + 10 km for reports.
    const ctx = context({ objects: [s], glm: [at(7.9, 0), at(8.2, 0)], lsrs: [report(14.9), report(15.3)], gusts: [{ ...at(0, -14.9), gustKt: 60, stationId: 'K1' }] });
    assert.deepEqual(ctx.glm.groups.map((g) => g.objectId), ['a', null]);
    assert.deepEqual(ctx.lsrs.map((r) => r.objectId), ['a', null]);
    assert.deepEqual(ctx.gusts.map((g) => g.objectId), ['a']);
});

test('where storms overlap, a report goes to the nearer centroid', () => {
    const objects = [storm('far', { east: -9 }), storm('near', { east: 7 })];
    const [lat, lon] = offset([SITE.lat, SITE.lon], 0, 0);
    const lsr = { lat, lon, time: T0, type: 'wind', magnitude: null };
    assert.equal(context({ objects, lsrs: [lsr] }).lsrs[0].objectId, 'near');
    assert.equal(context({ objects: [...objects].reverse(), lsrs: [lsr] }).lsrs[0].objectId, 'near', 'in either order');
});

test('attribution works across the dateline', () => {
    const site = { ...SITE, lat: 52, lon: 179.95 };
    const s = storm('a', { site, east: 2 });
    const [lat, lon] = offset([52, 179.95], 6, 0);
    assert.ok(lon < 0 && s.lon > 0, 'group and storm are on opposite sides');
    assert.equal(context({ objects: [s], glm: [{ lat, lon, time: T0 }] }, { site }).glm.groups[0].objectId, 'a');
});

// ---- Verification records --------------------------------------------------------------------------------------------

test('the record cone carries the 1σ spread at the ETA', () => {
    const ev = perimeter({ objects: [storm('a', { east: -30, uMs: 15 })], probSevere: { a: { hail: 0.9, wind: 0, tornado: 0, any: 0.9 } } }).evaluate();
    const c = hazardOf(ev, 'convective');
    const rec = ev.records.find((r) => r.hazard === 'convective');
    near(rec.cone.sigmaKm, Math.hypot(2, 0.15 * c.etaMin), 1e-9);
    assert.equal(rec.stormId, 'a');
    near(c.distanceMi, 30 / 1.609344, 1e-6);
    near(c.bearingDeg, 270, 1e-6);
    assert.equal(ev.records.find((r) => r.hazard === 'lightning').cone, null);
});
