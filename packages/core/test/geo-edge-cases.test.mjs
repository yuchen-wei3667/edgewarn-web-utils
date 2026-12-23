import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as g from '@edgewarn/web-utils/geo';

const near = (actual, expected, tol, msg) =>
    assert.ok(Math.abs(actual - expected) <= tol, `${msg ?? ''} got ${actual}, want ${expected} ± ${tol}`);
const polygon = (...rings) => ({ type: 'Polygon', coordinates: rings });
const box = (w, s, e, n) => [[w, s], [e, s], [e, n], [w, n], [w, s]];

test('distances across ±180 are short, in miles and in metres', () => {
    // 0.2° of the equator.
    near(g.distanceMiles(0, 179.9, 0, -179.9), ((0.2 * Math.PI) / 180) * 3958.8, 1e-6);
    near(g.distanceMeters(0, 179.9, 0, -179.9), ((0.2 * Math.PI) / 180) * 6371008.8, 1e-3);
    near(g.calculateBearing(0, 179.9, 0, -179.9), 90, 1e-9);
    near(g.calculateBearing(0, -179.9, 0, 179.9), 270, 1e-9);
});

test('miles and metres measure the same path', () => {
    for (const p of [[35, -97.5, 35.5, -97], [-33, 151, 40, -74], [89.9, 10, 89.9, -170]])
        near(g.distanceMiles(...p) * 1609.344, g.distanceMeters(...p), g.distanceMeters(...p) * 1e-5, `${p}`);
});

test('distanceMeters is half the circumference between antipodes', () => {
    for (let lat = -89; lat < 90; lat += 1) near(g.distanceMeters(lat, -180, -lat, 0), Math.PI * 6371008.8, 1, `from ${lat}`);
});

test('distanceMiles is half the circumference between antipodes', { todo: 'BUG core/src/geo/math.ts:27 — rounding makes a > 1, so sqrt(1 - a) is NaN for about 4% of antipodal pairs; distanceMeters guards this with Math.max(0, …)' }, () => {
    for (let lat = -89; lat < 90; lat += 1) near(g.distanceMiles(lat, -180, -lat, 0), Math.PI * 3958.8, 0.01, `from ${lat}`);
});

test('normalizeLongitude wraps finite longitudes and passes NaN through', () => {
    for (const [lon, want] of [[180.5, -179.5], [-180.5, 179.5], [359, -1], [720, 0], [97.5, 97.5]]) near(g.normalizeLongitude(lon), want, 1e-9, `${lon}`);
    assert.ok(Number.isNaN(g.normalizeLongitude(NaN)));
});

test('normalizeLongitude returns for an infinite longitude', { todo: 'BUG core/src/geo/math.ts:14 — Infinity - 360 is Infinity, so the loop never ends and hangs the thread' }, () => {
    // In a child process, so the hang can be cut short.
    const code = "import('@edgewarn/web-utils/geo').then((g) => { g.normalizeLongitude(Infinity); console.log('returned'); })";
    const child = spawnSync(process.execPath, ['-e', code], { cwd: import.meta.dirname, timeout: 1500, encoding: 'utf8' });
    assert.match(child.stdout, /returned/);
});

test('calculateDestination and distanceMeters undo each other', () => {
    for (const [lat, lon, metres, bearing] of [[35, -97.5, 50_000, 37], [-60, 10, 400_000, 250], [0, 0, 1, 180]]) {
        const [lat2, lon2] = g.calculateDestination(lat, lon, metres, bearing);
        // The two use radii 1.4 ppm apart, as documented.
        near(g.distanceMeters(lat, lon, lat2, lon2), metres, metres * 2e-6 + 1e-6);
        near(g.calculateBearing(lat, lon, lat2, lon2), bearing, 1e-3);
    }
});

test('a polygon cut at ±180, as GeoJSON asks, holds both sides', () => {
    const cut = { type: 'MultiPolygon', coordinates: [[box(179, 51, 180, 53)], [box(-180, 51, -179, 53)]] };
    for (const [lon, want] of [[179.5, true], [-179.5, true], [180, true], [-180, true], [178.9, false], [-178.9, false], [0, false]])
        assert.equal(g.pointInGeometry(52, lon, cut), want, `lon ${lon}`);
    near(g.geometryAreaM2(cut) / g.geometryAreaM2(polygon(box(10, 51, 12, 53))), 1, 1e-12, 'as large as the same box anywhere else');
});

test('containment in self-intersecting and zero-area rings', () => {
    const bowtie = polygon([[0, 0], [10, 10], [10, 0], [0, 10], [0, 0]]);
    for (const [lon, lat, want] of [[1, 5, true], [9, 5, true], [5, 1, false], [5, 9, false], [5, 5, true]])
        assert.equal(g.pointInGeometry(lat, lon, bowtie), want, `(${lon}, ${lat})`);
    const line = polygon([[0, 0], [10, 0], [0, 0]]);
    assert.equal(g.pointInGeometry(0, 5, line), true, 'on it');
    assert.equal(g.pointInGeometry(0.001, 5, line), false);
    for (const [lat, lon] of [[NaN, 5], [5, NaN], [Infinity, 5]]) assert.equal(g.pointInGeometry(lat, lon, bowtie), false, `${lat}, ${lon}`);
});

test('areas: the exact sphere strip, holes, and nothing for a line', () => {
    // A 1° × 1° box on the equator is R² · Δλ · sin 1°.
    const R = 6371008.8;
    const want = R * R * (Math.PI / 180) * Math.sin(Math.PI / 180);
    near(g.geometryAreaM2(polygon(box(0, 0, 1, 1))) / want, 1, 1e-12);
    near(g.geometryAreaM2(polygon(box(0, 0, 1, 1), box(0.5, 0, 1, 1))) / want, 0.5, 1e-12, 'half is a hole');
    assert.equal(g.geometryAreaM2(polygon([[0, 0], [1, 0], [0, 0]])), null);
    assert.equal(g.formatAlertCoverage(null), null);
    assert.equal(g.formatAlertCoverage(polygon(box(0, 0, 1, 1))), `≈ ${Math.round(want / 1609.344 ** 2).toLocaleString('en-US')} sq mi`);
});

test('centroid and radius of an off-centre and a self-cancelling polygon', () => {
    // [lat, lon]: an L of three unit squares has its centroid at the mean of theirs.
    const l = [[0, 0], [0, 2], [1, 2], [1, 1], [2, 1], [2, 0]];
    const [lat, lon] = g.getPolygonCentroid(l);
    near(lat, (0.5 + 0.5 + 1.5) / 3, 1e-12);
    near(lon, (0.5 + 1.5 + 0.5) / 3, 1e-12);
    // Equal and opposite lobes have no signed area: the vertex mean is used, not a division by zero.
    assert.deepEqual(g.getPolygonCentroid([[0, 0], [10, 10], [10, 0], [0, 10]]), [5, 5]);
    near(g.getPolygonApproxRadius([[-0.05, 0], [-0.05, 0.1], [0.05, 0.1], [0.05, 0]]), Math.sqrt(11113.2 ** 2 / Math.PI), 1, 'equal-area circle of an 11.1 km square');
});
