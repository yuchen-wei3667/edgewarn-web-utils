import test from 'node:test';
import assert from 'node:assert/strict';
import { haversineKm, initialBearingDeg, localFrame } from '../dist/index.js';
import {
    convexHull,
    dilate,
    disk,
    distanceToPolygonKm,
    localPolygon,
    pointInPolygon,
    ringToLocal,
} from '../dist/perimeter/geometry.js';
import { offset, R_KM, ringAround, vectorDistanceKm } from './helpers/scene.mjs';

const near = (actual, expected, tol, msg) =>
    assert.ok(Math.abs(actual - expected) <= tol, `${msg ?? ''} got ${actual}, want ${expected} ± ${tol}`);
const FRAME = localFrame(35, -97.5);
const poly = (points) => localPolygon(FRAME, Float64Array.from(points.flat()));
const SQUARE = poly([[0, 0], [10, 0], [10, 10], [0, 10]]);
const signedArea = (xy) => {
    let sum = 0;
    for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) sum += xy[j] * xy[i + 1] - xy[i] * xy[j + 1];
    return sum / 2;
};

test('haversineKm gives arc lengths known from the circumference', () => {
    near(haversineKm(0, 0, 0, 90), (Math.PI / 2) * R_KM, 1e-6, 'quarter equator');
    near(haversineKm(-90, 0, 90, 0), Math.PI * R_KM, 1e-6, 'pole to pole');
    near(haversineKm(10, 20, 11, 20), (Math.PI / 180) * R_KM, 1e-9, 'one degree of latitude');
    near(haversineKm(12, 34, -12, -146), Math.PI * R_KM, 1e-3, 'antipodes');
    assert.equal(haversineKm(35, -97.5, 35, -97.5), 0);
});

test('haversineKm is blind to where longitude wraps', () => {
    // 0.2° of longitude on the equator, whichever way the two ends are written.
    const want = ((0.2 * Math.PI) / 180) * R_KM;
    for (const [a, b] of [[179.9, -179.9], [-179.9, 179.9], [179.9, 180.1], [-180.1, -179.9]])
        near(haversineKm(0, a, 0, b), want, 1e-8, `${a} to ${b}`);
    assert.equal(haversineKm(51, 180, 51, -180) < 1e-9, true, '180°E and 180°W are one meridian');
});

test('haversineKm agrees with the vector angle at every scale', () => {
    for (const [a, b] of [
        [[35, -97.5], [35.0001, -97.5001]],
        [[52, 179.95], [51.7, -179.6]],
        [[89.9, 10], [89.9, -170]],
        [[-33, 151], [40, -74]],
    ])
        near(haversineKm(...a, ...b), vectorDistanceKm(a, b), 1e-7, `${a} to ${b}`);
});

test('initialBearingDeg: cardinals, the dateline, and the [0, 360) range', () => {
    near(initialBearingDeg(0, 0, 1, 0), 0, 1e-9);
    near(initialBearingDeg(0, 0, 0, 1), 90, 1e-9);
    near(initialBearingDeg(1, 0, 0, 0), 180, 1e-9);
    near(initialBearingDeg(0, 0, 0, -1), 270, 1e-9);
    near(initialBearingDeg(0, 179.9, 0, -179.9), 90, 1e-9, 'east over the dateline');
    near(initialBearingDeg(0, -179.9, 0, 179.9), 270, 1e-9, 'west over the dateline');
    // A hair west of north must not come back as 360.
    const west = initialBearingDeg(0, 0, 10, -1e-15);
    assert.ok(west >= 0 && west < 360, `${west}`);
});

test('localFrame places points where great circles from its centre reach', () => {
    for (const centre of [[35, -97.5], [52, 179.95], [-17, -179.99], [71, 25]]) {
        const frame = localFrame(...centre);
        for (const [e, n] of [[0, 0], [30, 0], [-30, 0], [0, 45], [12, -34], [-250, 180]]) {
            const point = offset(centre, e, n);
            const [x, y] = frame.toXY(...point);
            near(x, e, 1e-6, `${centre} east`);
            near(y, n, 1e-6, `${centre} north`);
            const [lat, lon] = frame.toLatLon(e, n);
            near(vectorDistanceKm([lat, lon], point), 0, 1e-6, `${centre} inverse`);
            assert.ok(lon >= -180 && lon < 180, `longitude ${lon} is wrapped`);
        }
    }
});

test('localFrame works over the pole: north past it comes down the opposite meridian', () => {
    const frame = localFrame(89.9, 20); // 11.12 km short of the pole
    const toPole = ((0.1 * Math.PI) / 180) * R_KM;
    const [lat, lon] = frame.toLatLon(0, toPole * 2);
    near(lat, 89.9, 1e-9);
    near(lon, -160, 1e-6);
});

test('ringToLocal drops only an exact closing vertex', () => {
    const open = ringAround([35, -97.5], [[0, 0], [10, 0], [10, 10]]);
    assert.equal(ringToLocal(FRAME, open).xy.length, 6);
    assert.deepEqual(ringToLocal(FRAME, [...open, open[0]]).xy, ringToLocal(FRAME, open).xy);
    assert.equal(ringToLocal(FRAME, []).xy.length, 0);
    assert.equal(ringToLocal(FRAME, [open[1]]).xy.length, 2, 'a lone vertex is kept');
});

test('a ring over the dateline is the same local shape as anywhere else', () => {
    const centre = [52, 179.95];
    const ring = ringAround(centre, [[-20, -10], [20, -10], [20, 10], [-20, 10]]);
    assert.ok(ring.some(([lon]) => lon > 0) && ring.some(([lon]) => lon < 0), 'the ring does straddle ±180');
    const local = ringToLocal(localFrame(...centre), ring);
    near(local.minX, -20, 1e-6);
    near(local.maxX, 20, 1e-6);
    near(signedArea(local.xy), 800, 1e-4, '40 × 20 km');
    assert.equal(pointInPolygon(local, 0, 0), true);
    assert.equal(pointInPolygon(local, 21, 0), false);
});

test('pointInPolygon: edges and vertices follow edgeInside, the interior does not', () => {
    for (const [x, y] of [[0, 0], [10, 10], [5, 0], [0, 5], [10, 5], [5, 10]]) {
        assert.equal(pointInPolygon(SQUARE, x, y, true), true, `(${x}, ${y}) included`);
        assert.equal(pointInPolygon(SQUARE, x, y, false), false, `(${x}, ${y}) excluded`);
    }
    for (const mode of [true, false]) {
        assert.equal(pointInPolygon(SQUARE, 5, 5, mode), true);
        assert.equal(pointInPolygon(SQUARE, 10.001, 5, mode), false);
        assert.equal(pointInPolygon(SQUARE, 5, -0.001, mode), false);
    }
});

test('pointInPolygon: a ray through vertices or along an edge is counted once', () => {
    const diamond = poly([[0, -5], [5, 0], [0, 5], [-5, 0]]);
    assert.equal(pointInPolygon(diamond, 0, 0), true, 'ray leaves through a vertex');
    assert.equal(pointInPolygon(diamond, -6, 0), false, 'ray enters and leaves through vertices');
    const notch = poly([[0, 0], [10, 0], [10, 10], [6, 10], [6, 4], [4, 4], [4, 10], [0, 10]]); // a U
    assert.equal(pointInPolygon(notch, 5, 7), false, 'inside the notch');
    assert.equal(pointInPolygon(notch, 2, 4), true, 'level with the notch floor');
    assert.equal(pointInPolygon(notch, 5, 2), true, 'below the notch');
});

test('pointInPolygon: winding direction and repeated vertices do not matter', () => {
    const doubled = poly([[0, 0], [0, 0], [10, 0], [10, 10], [10, 10], [0, 10], [0, 0]]);
    const clockwise = poly([[0, 10], [10, 10], [10, 0], [0, 0]]);
    for (const [x, y, want] of [[5, 5, true], [11, 5, false], [-1, 0, false], [10, 5, true]])
        for (const p of [SQUARE, doubled, clockwise]) assert.equal(pointInPolygon(p, x, y), want, `(${x}, ${y})`);
});

test('pointInPolygon: a self-intersecting ring uses the even-odd rule', () => {
    const bowtie = poly([[0, 0], [10, 10], [10, 0], [0, 10]]); // lobes left and right of (5, 5)
    assert.equal(pointInPolygon(bowtie, 1, 5), true, 'left lobe');
    assert.equal(pointInPolygon(bowtie, 9, 5), true, 'right lobe');
    assert.equal(pointInPolygon(bowtie, 5, 1), false, 'open below the crossing');
    assert.equal(pointInPolygon(bowtie, 5, 9), false, 'open above the crossing');
    assert.equal(pointInPolygon(bowtie, 5, 5, true), true, 'the crossing lies on two edges');
    assert.equal(pointInPolygon(bowtie, 5, 5, false), false);
    // The core of a pentagram is wound twice: outside by even-odd.
    const star = poly([0, 2, 4, 1, 3].map((k) => [10 * Math.sin((k * 2 * Math.PI) / 5), 10 * Math.cos((k * 2 * Math.PI) / 5)]));
    assert.equal(pointInPolygon(star, 0, 0), false);
    assert.equal(pointInPolygon(star, 0, 7), true, 'inside a tip');
});

test('pointInPolygon: shapes without area hold only their own points', () => {
    const line = poly([[0, 0], [10, 0], [5, 0]]);
    assert.equal(pointInPolygon(line, 7, 0, true), true);
    assert.equal(pointInPolygon(line, 7, 0, false), false);
    assert.equal(pointInPolygon(line, 7, 0.001, true), false);
    const dot = poly([[3, 3]]);
    assert.equal(pointInPolygon(dot, 3, 3), true);
    assert.equal(pointInPolygon(dot, 3, 3.001), false);
    assert.equal(pointInPolygon(poly([]), 0, 0), false);
});

test('pointInPolygon: a non-finite point is never inside', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
        assert.equal(pointInPolygon(SQUARE, bad, 5), false, `x = ${bad}`);
        assert.equal(pointInPolygon(SQUARE, 5, bad), false, `y = ${bad}`);
    }
});

test('distanceToPolygonKm: zero inside and on the edge, else the nearest edge or corner', () => {
    assert.equal(distanceToPolygonKm(SQUARE, 5, 5), 0);
    assert.equal(distanceToPolygonKm(SQUARE, 10, 5), 0);
    near(distanceToPolygonKm(SQUARE, 13, 5), 3, 1e-12, 'beside an edge');
    near(distanceToPolygonKm(SQUARE, 13, 14), 5, 1e-12, '3-4-5 from the corner');
    near(distanceToPolygonKm(poly([[0, 0], [10, 0]]), 5, 2), 2, 1e-12, 'a segment');
    assert.equal(distanceToPolygonKm(poly([]), 0, 0), Infinity);
});

test('convexHull keeps the corners, counter-clockwise, whatever the input order', () => {
    const corners = [[0, 0], [10, 0], [10, 10], [0, 10]];
    const extra = [[5, 5], [5, 0], [10, 5], [0, 0], [2, 8], [10, 10]]; // interior, on edges, repeated
    for (const pts of [[...corners, ...extra], [...extra, ...corners].reverse()]) {
        const hull = convexHull(pts.flat());
        assert.equal(hull.length, 8);
        near(signedArea(hull), 100, 1e-12, 'positive area is counter-clockwise');
    }
    near(signedArea(convexHull([0, 0, 10, 0, 10, 10, 6, 10, 6, 4, 4, 4, 4, 10, 0, 10])), 100, 1e-12, 'the notch fills in');
});

test('convexHull of points with no area adds none', () => {
    assert.deepEqual([...convexHull([])], []);
    assert.deepEqual([...convexHull([3, 4])], [3, 4]);
    assert.deepEqual([...convexHull([3, 4, 1, 2])], [1, 2, 3, 4]);
    assert.deepEqual([...convexHull([0, 0, 3, 3, 1, 1, 2, 2])], [0, 0, 3, 3], 'collinear: its two ends');
    assert.equal(signedArea(convexHull([7, 7, 7, 7, 7, 7])), 0);
});

/** Largest overshoot of a circle drawn as a polygon around it. */
const overshoot = (sides) => 1 / Math.cos(Math.PI / sides);

test('disk contains its circle and overshoots by less than half a percent', () => {
    const d = disk(FRAME, 3, -2, 10);
    for (let deg = 0; deg < 360; deg += 1.7) {
        const [c, s] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
        assert.equal(pointInPolygon(d, 3 + 10 * c, -2 + 10 * s), true, `${deg}° on the circle`);
        assert.equal(pointInPolygon(d, 3 + 10.05 * c, -2 + 10.05 * s), false, `${deg}° just outside`);
    }
});

test('dilate grows a hull by r in every direction, never by more than 2% of r extra', () => {
    const shapes = { square: [[-5, -5], [5, -5], [5, 5], [-5, 5]], segment: [[-4, 0], [4, 0]], point: [[1, 1]] };
    for (const [name, pts] of Object.entries(shapes)) {
        const [w, h, cx, cy] = { square: [5, 5, 0, 0], segment: [4, 0, 0, 0], point: [0, 0, 1, 1] }[name];
        const grown = dilate(poly(pts), 2);
        for (let x = -9; x <= 9; x += 0.37)
            for (let y = -9; y <= 9; y += 0.41) {
                // Distance to an axis-aligned box, from first principles.
                const d = Math.hypot(Math.max(0, Math.abs(x - cx) - w), Math.max(0, Math.abs(y - cy) - h));
                const inside = pointInPolygon(grown, x, y);
                if (d <= 2) assert.equal(inside, true, `${name} (${x}, ${y}) at ${d}`);
                if (d > 2 * overshoot(16)) assert.equal(inside, false, `${name} (${x}, ${y}) at ${d}`);
            }
    }
});

test('dilate by zero is the hull; a self-intersecting footprint is covered by its hull', () => {
    const bowtie = poly([[0, 0], [10, 10], [10, 0], [0, 10]]);
    const hull = dilate(bowtie, 0);
    near(signedArea(hull.xy), 100, 1e-12);
    assert.equal(pointInPolygon(hull, 5, 1), true, 'the gap between the lobes');
    assert.equal(dilate(poly([]), 3).xy.length, 0, 'nothing stays nothing');
});
