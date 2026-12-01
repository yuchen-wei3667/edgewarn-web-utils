import test from 'node:test';
import assert from 'node:assert/strict';
import {
    areaHistogram,
    areaSamples,
    areaStats,
    getDataset,
    projectionFor,
    summarizeArea,
} from '@edgewarn/web-utils/models';

const gfs = projectionFor(getDataset('gfs').grid);
const hrrr = projectionFor(getDataset('hrrr').grid);

/** A field from a function of lat/lon, one value per cell. */
function field(proj, f) {
    const out = new Float32Array(proj.nx * proj.ny);
    for (let j = 0; j < proj.ny; j++)
        for (let i = 0; i < proj.nx; i++) {
            const [lat, lon] = proj.inverse(i, j);
            out[j * proj.nx + i] = f(lat, lon);
        }
    return out;
}

const square = (west, south, east, north) => ({
    type: 'Polygon',
    coordinates: [
        [
            [west, south],
            [east, south],
            [east, north],
            [west, north],
            [west, south],
        ],
    ],
});

test('a lat/lon box takes the cells whose centres lie inside, weighted by area', () => {
    const lat = field(gfs, (la) => la);
    const s = areaSamples(gfs, lat, { west: -100, south: 30, east: -90, north: 40 });
    // 0.25° cells: 41 rows by 41 columns, edges included.
    assert.equal(s.values.length, 41 * 41);
    assert.equal(s.missing, 0);
    // Cells at 30°N cover more ground than cells at 40°N.
    const at = (la) => s.weightsKm2[[...s.values].findIndex((v) => Math.abs(v - la) < 1e-6)];
    assert.ok(
        Math.abs(at(30) / at(40) - Math.cos((30 * Math.PI) / 180) / Math.cos((40 * Math.PI) / 180)) < 1e-3,
    );
    // 10.25° by 10.25° (the edge cells reach half a cell past the box): about 1,140 km by 935 km.
    const total = s.weightsKm2.reduce((a, b) => a + b, 0);
    assert.ok(total > 1.03e6 && total < 1.1e6, String(total));
});

test('a polygon and the same box give the same cells; a triangle takes about half', () => {
    const ones = new Float32Array(gfs.nx * gfs.ny).fill(1);
    const box = areaSamples(gfs, ones, { west: -100, south: 30, east: -90, north: 40 });
    const poly = areaSamples(gfs, ones, square(-100, 30, -90, 40));
    assert.deepEqual([...poly.cells], [...box.cells]);
    const tri = areaSamples(gfs, ones, {
        type: 'Polygon',
        coordinates: [
            [
                [-100, 30],
                [-90, 30],
                [-90, 40],
                [-100, 30],
            ],
        ],
    });
    const share = tri.values.length / box.values.length;
    assert.ok(share > 0.48 && share < 0.55, String(share));
});

test('a multipolygon adds its parts, and a hole is left out', () => {
    const ones = new Float32Array(gfs.nx * gfs.ny).fill(1);
    const a = areaSamples(gfs, ones, square(-100, 30, -98, 32));
    const two = areaSamples(gfs, ones, {
        type: 'MultiPolygon',
        coordinates: [square(-100, 30, -98, 32).coordinates, square(-80, 30, -78, 32).coordinates],
    });
    assert.equal(two.values.length, 2 * a.values.length);
    const holed = areaSamples(gfs, ones, {
        type: 'Polygon',
        coordinates: [
            square(-100, 30, -90, 40).coordinates[0],
            square(-96.1, 34.1, -93.9, 35.9).coordinates[0],
        ],
    });
    const full = areaSamples(gfs, ones, square(-100, 30, -90, 40));
    assert.equal(full.values.length - holed.values.length, 9 * 7);
});

test('a box across the antimeridian on a global grid', () => {
    const lon = field(gfs, (_, lo) => lo);
    const s = areaSamples(gfs, lon, { west: 179, south: -1, east: -179, north: 1 });
    assert.equal(s.values.length, 9 * 9);
    assert.ok([...s.values].every((v) => Math.abs(v) >= 179));
});

test('statistics are area-weighted, and missing cells are counted apart', () => {
    const lat = field(gfs, (la) => la);
    const st = areaStats(gfs, lat, { west: -100, south: 0, east: -90, north: 80 }, { thresholds: [40, 100] });
    // Low latitudes cover more ground, so the area mean sits below the plain middle (40).
    assert.ok(st.mean > 30 && st.mean < 40, String(st.mean));
    assert.equal(st.min, 0);
    assert.equal(st.max, 80);
    assert.ok(st.percentiles[50] < 40);
    assert.ok(st.fractionAtOrAbove[40] < 0.5);
    assert.equal(st.fractionAtOrAbove[100], 0);

    const plain = areaStats(gfs, lat, { west: -100, south: 0, east: -90, north: 80 }, { unweighted: true });
    assert.ok(Math.abs(plain.mean - 40) < 1e-6);
    assert.ok(Math.abs(plain.percentiles[50] - 40) < 1e-6);
    assert.ok(Math.abs(plain.percentiles[10] - 8) < 0.01);

    const gaps = field(gfs, (la) => (la > 35 ? NaN : la));
    const g = areaStats(gfs, gaps, { west: -100, south: 30, east: -90, north: 40 });
    assert.equal(g.count, 21 * 41);
    assert.equal(g.missing, 20 * 41);
    assert.equal(g.max, 35);
});

test('an area with no values gives nulls, not NaN', () => {
    const empty = areaStats(gfs, new Float32Array(gfs.nx * gfs.ny).fill(NaN), square(-100, 30, -99, 31));
    assert.equal(empty.count, 0);
    assert.ok(empty.missing > 0);
    assert.equal(empty.mean, null);
    assert.equal(empty.stdDev, null);
    assert.equal(empty.percentiles[50], null);
    assert.equal(empty.areaKm2, 0);
});

test('a Lambert grid: cells near 3 km square, and only the part on the grid counts', () => {
    const ones = new Float32Array(hrrr.nx * hrrr.ny).fill(1);
    const s = areaSamples(hrrr, ones, square(-98, 35, -97, 36));
    const mean = s.weightsKm2.reduce((a, b) => a + b, 0) / s.values.length;
    assert.ok(Math.abs(mean - 9) < 0.3, String(mean));
    const total = s.weightsKm2.reduce((a, b) => a + b, 0);
    const expected = 111.32 * 111.32 * Math.cos((35.5 * Math.PI) / 180);
    assert.ok(Math.abs(total / expected - 1) < 0.02, String(total / expected));
    // Far off the grid: nothing.
    assert.equal(areaSamples(hrrr, ones, square(10, 10, 11, 11)).values.length, 0);
});

test('histograms by edges, by width and by count', () => {
    const lat = field(gfs, (la) => la);
    const s = areaSamples(gfs, lat, { west: -100, south: 30, east: -90, north: 40 }, { unweighted: true });
    const byEdges = areaHistogram(s, { edges: [30, 35, 40] });
    // 30 to 34.75 is 20 rows, 35 to 40 is 21 (the top edge belongs to the last bin).
    assert.deepEqual(byEdges.counts, [20 * 41, 21 * 41]);
    assert.equal(byEdges.below + byEdges.above, 0);
    assert.ok(Math.abs(byEdges.fractions[0] + byEdges.fractions[1] - 1) < 1e-12);

    const narrow = areaHistogram(s, { edges: [32, 38] });
    assert.equal(narrow.below, 8 * 41);
    assert.equal(narrow.above, 8 * 41);

    const byWidth = areaHistogram(s, { binWidth: 4 });
    assert.deepEqual(byWidth.edges, [28, 32, 36, 40]);
    assert.equal(
        byWidth.counts.reduce((a, b) => a + b, 0),
        s.values.length,
    );

    const byCount = areaHistogram(s, { bins: 5 });
    assert.equal(byCount.edges.length, 6);
    assert.equal(byCount.edges[0], 30);
    assert.equal(byCount.edges[5], 40);

    const flat = areaHistogram(s, { bins: 2, min: 50, max: 60 });
    assert.equal(flat.below, s.values.length);

    assert.throws(() => areaHistogram(s, { edges: [1, 1] }), /ascending/);
    assert.throws(() => areaHistogram(s, { binWidth: 0 }), /positive/);
    assert.throws(() => areaHistogram(s, { bins: 1.5 }), /integer/);
});

test('the values must match the grid', () => {
    assert.throws(() => areaSamples(gfs, new Float32Array(4), square(0, 0, 1, 1)), /Expected/);
    assert.throws(
        () =>
            summarizeArea(areaSamples(gfs, new Float32Array(gfs.nx * gfs.ny), square(0, 0, 1, 1)), {
                percentiles: [101],
            }),
        /range/,
    );
});
