import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCycleContext, contextFromArrays, F16_MISSING, F16_TABLE, f16bits, f16round, FIELDS, latLonGrid, localFrame, validatePolicy } from '../dist/index.js';
import { disk } from '../dist/perimeter/geometry.js';
import { absentField, fieldView, scanCells, subsetView } from '../dist/perimeter/field.js';
import { MIN, T0, vectorDistanceKm } from './helpers/scene.mjs';

const MRMS = { lat0: 36, lon0: -98.5, dLat: -0.01, dLon: 0.01, rows: 200, cols: 200 };

/** A float16 field over a whole lat/lon grid whose value in each cell comes from `value(row, col)`. */
function wholeGrid(spec, value) {
    const data = new Uint16Array(spec.rows * spec.cols);
    for (let i = 0; i < data.length; i++) data[i] = f16bits(value(Math.floor(i / spec.cols), i % spec.cols));
    return fieldView('refl', { grid: latLonGrid(spec), encoding: FIELDS.refl, validTime: T0, tiles: [{ row0: 0, col0: 0, rows: spec.rows, cols: spec.cols, data }] }, T0);
}

test('every finite float16 pattern survives decode then encode', () => {
    for (let h = 0; h < 65536; h++) {
        const exponent = (h >> 10) & 31;
        if (exponent === 31) continue;
        if (f16bits(F16_TABLE[h]) !== h) assert.fail(`0x${h.toString(16)} came back as 0x${f16bits(F16_TABLE[h]).toString(16)}`);
    }
    assert.equal(F16_TABLE[0x3c00], 1);
    assert.equal(F16_TABLE[0x0001], 2 ** -24, 'smallest subnormal');
    assert.equal(F16_TABLE[0x7bff], 65504, 'largest finite');
});

test('float16 encoding of infinities, signed zero and overflow', () => {
    assert.equal(f16bits(Infinity), 0x7c00);
    assert.equal(f16bits(-Infinity), 0xfc00);
    assert.equal(f16bits(-70000), 0xfc00);
    assert.equal(f16bits(-0), 0x8000);
    assert.equal(f16bits(0), 0);
    assert.equal(f16round(-65520), -Infinity);
    assert.equal(f16round(2 ** -26), 0, 'below half the smallest subnormal');
    assert.ok(Number.isNaN(f16round(NaN)));
    // 1 + 2^-11 lies halfway between 1 and 1 + 2^-10; 1 + 3·2^-11 halfway between odd and even.
    assert.equal(f16round(1 + 2 ** -11), 1);
    assert.equal(f16round(1 + 3 * 2 ** -11), 1 + 2 ** -9);
});

test('latLonGrid.index picks the nearest cell and is null outside the outer half cell', () => {
    const g = latLonGrid(MRMS);
    const corner = g.index(36, -98.5);
    assert.ok(corner.row === 0 && corner.col === 0, 'a −0 index is still 0');
    assert.deepEqual(g.index(35.004, -97.496), { row: 100, col: 100 });
    assert.deepEqual(g.index(35.006, -97.504), { row: 99, col: 100 });
    assert.equal(g.index(36.006, -98), null, 'north of row 0');
    assert.equal(g.index(34.004, -98), null, 'south of the last row');
    assert.equal(g.index(35, -98.506), null);
    assert.equal(g.index(35, -96.504), null);
    const [lat, lon] = g.center(100, 50);
    assert.ok(Math.abs(lat - 35) < 1e-9 && Math.abs(lon + 98) < 1e-9);
});

test('latLonGrid.window covers the box, clips to the grid and is null when they miss', () => {
    const south = latLonGrid(MRMS);
    const north = latLonGrid({ ...MRMS, lat0: 34, dLat: 0.01 });
    const w = south.window(34.995, 35.015, -98.005, -97.985);
    assert.deepEqual(w, { r0: 98, r1: 101, c0: 49, c1: 52 });
    assert.deepEqual(north.window(34.995, 35.015, -98.005, -97.985), { r0: 99, r1: 102, c0: 49, c1: 52 }, 'rows running north');
    assert.deepEqual(south.window(-90, 90, -180, 180), { r0: 0, r1: 199, c0: 0, c1: 199 });
    assert.equal(south.window(40, 41, -98, -97), null);
    assert.equal(south.window(35, 35.5, -90, -89), null);
});

test('latLonGrid.index of a non-finite position is outside the grid', { todo: 'BUG field.ts:54 — NaN passes every range check, so index returns { row: NaN, col: NaN } and a view then reads undefined' }, () => {
    const g = latLonGrid(MRMS);
    assert.equal(g.index(NaN, -98), null);
    assert.equal(g.index(35, NaN), null);
});

test('scanCells visits exactly the cells whose centres are in the shape', () => {
    const view = wholeGrid(MRMS, () => 1);
    const site = [35, -97.5];
    const area = disk(localFrame(...site), 0, 0, 7);
    const visited = new Set();
    scanCells(view, area, (_v, row, col) => visited.add(row * MRMS.cols + col));
    for (let r = 0; r < MRMS.rows; r++)
        for (let c = 0; c < MRMS.cols; c++) {
            const d = vectorDistanceKm(site, [MRMS.lat0 + r * MRMS.dLat, MRMS.lon0 + c * MRMS.dLon]);
            const seen = visited.has(r * MRMS.cols + c);
            if (d <= 7) assert.ok(seen, `cell ${r},${c} at ${d} km was skipped`);
            if (d > 7.04) assert.ok(!seen, `cell ${r},${c} at ${d} km was visited`);
        }
});

test('maxIn skips missing cells and is NaN only when all are missing', () => {
    const area = disk(localFrame(35, -97.5), 0, 0, 2.5);
    const mostly = wholeGrid(MRMS, (r, c) => (r === 100 && c === 101 ? -12 : NaN));
    assert.equal(mostly.maxIn(area), -12, 'a negative value beats missing');
    assert.ok(Number.isNaN(wholeGrid(MRMS, () => NaN).maxIn(area)));
    assert.equal(wholeGrid(MRMS, (r, c) => (r === 100 && c === 100 ? Infinity : 3)).maxIn(area), Infinity);
    const off = disk(localFrame(45, -97.5), 0, 0, 2.5);
    assert.ok(Number.isNaN(mostly.maxIn(off)), 'a shape off the grid holds nothing');
    assert.equal(mostly.cellsIn(off).length, 0);
});

test('tiles: each cell reads from the tile that holds it, gaps read missing', () => {
    const encoding = FIELDS.spt;
    const tile = (row0, col0, values) => ({ row0, col0, rows: 2, cols: 2, data: Uint8Array.from(values) });
    const view = fieldView('spt', { grid: latLonGrid(MRMS), encoding, validTime: T0 - 90_000, tiles: [tile(0, 0, [1, 2, 3, 255]), tile(10, 20, [6, 7, 91, 96])] }, T0);
    assert.equal(view.get(1, 0), 3);
    assert.equal(view.get(10, 21), 7);
    assert.equal(view.get(11, 21), 96);
    assert.ok(Number.isNaN(view.get(1, 1)), '255 is the missing code');
    assert.ok(Number.isNaN(view.get(5, 5)), 'between tiles');
    assert.ok(Number.isNaN(view.get(-1, 0)));
    assert.equal(view.ageS, 90, 'milliseconds in, seconds out');
    assert.equal(fieldView('spt', { grid: latLonGrid(MRMS), encoding, validTime: T0 + 5000, tiles: [] }, T0).ageS, 0, 'valid after the cycle is new, not negative');
    assert.throws(() => fieldView('spt', { grid: latLonGrid(MRMS), encoding, validTime: T0, tiles: [{ row0: 0, col0: 0, rows: 2, cols: 2, data: new Uint8Array(3) }] }, T0), /tile size 3 != 2×2/);
});

test('a subset view reads only its cells, and an absent field is missing and infinitely old', () => {
    const base = wholeGrid(MRMS, (r, c) => (r === 100 && c === 100 ? 50 : 10));
    const area = disk(localFrame(35, -97.5), 0, 0, 5);
    const sub = subsetView(base, [{ row: 100, col: 101 }, { row: 0, col: 0 }]);
    assert.deepEqual([...sub.cellsIn(area)], [10], 'the far cell is outside the shape');
    assert.equal(sub.get(100, 100), 50, 'get still reads the shared grid');
    const none = absentField('mesh', FIELDS.mesh);
    assert.equal(none.ageS, Infinity);
    assert.ok(Number.isNaN(none.get(0, 0)));
    assert.ok(Number.isNaN(none.maxIn(area)));
    assert.equal(none.grid.index(35, -97.5), null);
});

// ---- The dateline ------------------------------------------------------------------------------------------------

/** Cells of `spec` within `km` of `site`, found by checking every cell. */
function cellsWithin(spec, site, km) {
    let n = 0;
    for (let r = 0; r < spec.rows; r++)
        for (let c = 0; c < spec.cols; c++)
            if (vectorDistanceKm(site, [spec.lat0 + r * spec.dLat, spec.lon0 + c * spec.dLon]) <= km) n++;
    return n;
}
const DATELINE_TODO = 'BUG field.ts:117-119 — the window is min..max of wrapped corner longitudes, so a shape over ±180 scans the wrong columns';

test('a shape over ±180 reads its cells on a −180…180 grid', { todo: DATELINE_TODO }, () => {
    const spec = { lat0: 52.5, lon0: -180, dLat: -0.1, dLon: 0.1, rows: 11, cols: 3600 };
    const site = [52, 179.95];
    const want = cellsWithin(spec, site, 20);
    assert.ok(want > 10, `${want} cells to find`);
    assert.ok(wholeGrid(spec, () => 40).cellsIn(disk(localFrame(...site), 0, 0, 20)).length >= want);
});

test('a shape over ±180 reads its cells on a regional grid that runs past 180', { todo: DATELINE_TODO }, () => {
    const spec = { lat0: 52.5, lon0: 179, dLat: -0.01, dLon: 0.01, rows: 101, cols: 200 }; // 179°E … 179°W
    // The only echo is 3.4 km east of the site, on the far side of the dateline.
    const view = wholeGrid(spec, (r, c) => (r === 50 && c === 103 ? 55 : 0));
    const site = [52, 179.98];
    assert.ok(vectorDistanceKm(site, [52, 180.03]) < 4);
    assert.equal(view.maxIn(disk(localFrame(...site), 0, 0, 5)), 55);
});

// ---- The 6-minute rain mean ---------------------------------------------------------------------------------------

const SMALL = { lat0: 35, lon0: -97.5, dLat: -0.01, dLon: 0.01, rows: 1, cols: 5 };
const policy = validatePolicy();

test('spr_mean6 averages the three newest frames over liquid codes only', () => {
    const ctx = contextFromArrays({
        cycleTime: T0,
        grid: SMALL,
        policy,
        //               rain  hail  snow  no code  one frame missing
        fields: { spt: [1, 7, 3, NaN, 1] },
        sprFrames: [[999, 999, 999, 999, 999], [3, 6, 9, 9, 3], [6, 6, 9, 9, NaN], [12, 6, 9, 9, 3]],
    });
    const mean = ctx.field('spr_mean6');
    assert.equal(mean.get(0, 0), 7, '(3 + 6 + 12) / 3; the fourth-newest frame is left out');
    assert.equal(mean.get(0, 1), 6, 'rain mixed with hail counts as liquid');
    assert.equal(mean.get(0, 2), 0, 'snow is no rain, not missing');
    assert.ok(Number.isNaN(mean.get(0, 3)));
    assert.ok(Number.isNaN(mean.get(0, 4)));
    assert.equal(mean.encoding.unit, 'mm/h');
});

test('spr_mean6 needs three frames and the precipitation type', () => {
    const base = { cycleTime: T0, grid: SMALL, policy };
    const frame = [9, 9, 9, 9, 9];
    assert.equal(contextFromArrays({ ...base, fields: { spt: [1, 1, 1, 1, 1] }, sprFrames: [frame, frame] }).field('spr_mean6').ageS, Infinity);
    assert.equal(contextFromArrays({ ...base, sprFrames: [frame, frame, frame] }).field('spr_mean6').ageS, Infinity);
});

test('spr_mean6 is as old as its oldest input', () => {
    const input = (name, validTime, data) => ({ grid: latLonGrid(SMALL), encoding: FIELDS[name], validTime, tiles: [{ row0: 0, col0: 0, rows: 1, cols: 5, data }] });
    const rain = Uint16Array.from([1, 1, 1, 1, 1], f16bits);
    const feeds = { cycleTime: T0, ages: {}, objects: [], probSevere: {}, glm: [], gauges: {}, nws: [], gusts: [], lsrs: [], rrfs: null, abi: null };
    const age = (sptMin) =>
        buildCycleContext(
            { fields: { spt: input('spt', T0 - sptMin * MIN, new Uint8Array(5).fill(1)) }, sprFrames: [5, 3, 1].map((m) => input('spr', T0 - m * MIN, rain)) },
            feeds,
            [],
            policy,
        ).field('spr_mean6').ageS;
    assert.equal(age(1), 300);
    assert.equal(age(8), 480, 'an older precipitation type counts too');
});

test('a field stored in another unit or width is refused', () => {
    const input = (encoding) => ({ grid: latLonGrid(SMALL), encoding, validTime: T0, tiles: [] });
    const feeds = { cycleTime: T0, ages: {}, objects: [], probSevere: {}, glm: [], gauges: {}, nws: [], gusts: [], lsrs: [], rrfs: null, abi: null };
    const build = (fields, sprFrames = []) => buildCycleContext({ fields, sprFrames }, feeds, [], policy);
    assert.throws(() => build({ mesh: input({ kind: 'f16', unit: 'in' }) }), /mesh: stored as f16 in, expected f16 mm/);
    assert.throws(() => build({ spt: input({ kind: 'f16', unit: 'category' }) }), /spt/);
    const spr = input({ kind: 'f16', unit: 'in/h' });
    assert.throws(() => build({ spt: input(FIELDS.spt) }, [spr, spr, spr]), /spr: stored as f16 in\/h, expected f16 mm\/h/);
    assert.throws(() => contextFromArrays({ cycleTime: T0, grid: SMALL, fields: { mesh: [1, 2] } }), /2 values for a 5-cell grid/);
    assert.equal(F16_TABLE[F16_MISSING] === F16_TABLE[F16_MISSING], false, 'missing decodes to NaN');
});
