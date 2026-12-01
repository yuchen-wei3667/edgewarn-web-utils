import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BytesSource,
    GMGSI_COLS,
    GMGSI_ROWS,
    GMGSI_MAX_LAT,
    GMGSI_MIN_LAT,
    gmgsiColOfLon,
    gmgsiLatOfRow,
    gmgsiLonOfCol,
    gmgsiRowOfLat,
    gmgsiValueAt,
    readGmgsi,
} from '@edgewarn/web-utils/goes';
import { buildHdf5 } from './helpers/hdf5-builder.mjs';

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);

// Centres read from the lat and lon arrays of GLOBCOMPLIR_nc.2025060200 (the v3 files carry the same grid).
const LAT_COL0 = { 0: 72.71540832519531, 1: 72.69400024414062, 1499: 0.0000152587890625, 1500: -0.07199859619140625, 2998: -72.71538543701172, 2999: -72.73677062988281 };
const LON_ROW0 = { 0: 179.99961853027344, 1: -179.92837524414062, 2: -179.8563690185547, 2499: -0.05000000074505806, 4997: 179.828369140625, 4998: 179.90037536621094 };

test('the grid matches the latitudes and longitudes in the files', () => {
    for (const [r, lat] of Object.entries(LAT_COL0)) near(gmgsiLatOfRow(+r), lat, 2e-4, `row ${r}`);
    for (const [c, lon] of Object.entries(LON_ROW0)) near(gmgsiLonOfCol(+c), lon, 2e-4, `col ${c}`);
    assert.ok(GMGSI_MAX_LAT > 72.7 && GMGSI_MAX_LAT < 72.8);
    near(GMGSI_MIN_LAT, -GMGSI_MAX_LAT, 0.1, 'symmetric');
});

test('rows and columns invert latitudes and longitudes', () => {
    for (const r of [0, 10.25, 1499, 2200, 2999]) near(gmgsiRowOfLat(gmgsiLatOfRow(r)), r, 1e-9, `row ${r}`);
    for (const c of [0, 1, 2499.5, 4998]) near(gmgsiColOfLon(gmgsiLonOfCol(c)), c, 1e-6, `col ${c}`);
    near(gmgsiColOfLon(-180), 0.0056, 0.001, 'date line');
    assert.ok(gmgsiColOfLon(180.01 - 360) < 0.5, 'just past the date line wraps west');
    assert.ok(gmgsiRowOfLat(80) < 0);
});

test('reads the image and finds the pixel under a point', async () => {
    const at = ([, r, c]) => (r === 1500 && c === 2500 ? -9999 : (r + 3 * c) % 256);
    const bytes = buildHdf5([
        { name: 'data', dims: [1, GMGSI_ROWS, GMGSI_COLS], chunk: [1, 1000, 1000], filters: ['shuffle', 'deflate'], at },
        // The reader fetches a whole B-tree node at once; a real file never ends right after one.
        { name: 'lat', dims: [1024], data: new Float32Array(1024) },
    ]);
    const image = await readGmgsi(new BytesSource(new Uint8Array(bytes)));
    assert.equal(image.width, GMGSI_COLS);
    assert.equal(image.height, GMGSI_ROWS);
    assert.equal(image.values[7 * GMGSI_COLS + 11], (7 + 33) % 256);
    assert.ok(Number.isNaN(image.values[1500 * GMGSI_COLS + 2500]));
    // Norman, Oklahoma.
    const r = Math.round(gmgsiRowOfLat(35.22)), c = Math.round(gmgsiColOfLon(-97.44));
    assert.equal(gmgsiValueAt(image, -97.44, 35.22), (r + 3 * c) % 256);
    assert.equal(gmgsiValueAt(image, gmgsiLonOfCol(2500), gmgsiLatOfRow(1500)), null);
    assert.equal(gmgsiValueAt(image, 0, 85), null);
});

test('refuses a file off the grid', async () => {
    const bytes = buildHdf5([{ name: 'data', dims: [1, 4, 5], data: new Float32Array(20) }]);
    await assert.rejects(readGmgsi(new BytesSource(new Uint8Array(bytes))), /not 3000x4999/);
    const none = buildHdf5([{ name: 'lat', dims: [2], data: new Float32Array(2) }]);
    await assert.rejects(readGmgsi(new BytesSource(new Uint8Array(none))), /no GMGSI data/);
});
