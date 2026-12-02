import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BytesSource, Hdf5File, cfSecondsEpoch, glmFlashCounts, readGlmFlashes } from '@edgewarn/web-utils/goes';

// Two real GOES-18 GLM-L2-LCFA files from 15 Jan 2024, gzipped: 10:50:20 to 10:50:40 UTC with six flashes,
// and 10:04:40 to 10:05:00 with none. Expected values were read with h5py, applying `_Unsigned`,
// `scale_factor` and `add_offset` by hand.
const source = (name) =>
    new BytesSource(new Uint8Array(gunzipSync(readFileSync(new URL(`./fixtures/goes/${name}`, import.meta.url)))));

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

test('reads the flashes of a GLM file with their times, energy and area', async () => {
    const glm = await readGlmFlashes(source('glm-g18-20240151050200.nc.gz'));
    assert.equal(glm.satellite, 'G18');
    assert.equal(glm.startMs, Date.UTC(2024, 0, 15, 10, 50, 20));
    assert.equal(glm.endMs, Date.UTC(2024, 0, 15, 10, 50, 40));
    assert.deepEqual(glm.flashes.map((f) => f.id), [39371, 39372, 39373, 39374, 39377, 39378]);
    const [f] = glm.flashes;
    near(f.lat, 29.464937210083008, 1e-6);
    near(f.lon, -173.30606079101562, 1e-6);
    // 10.0748 s after 10:50:20, lasting until 10.7706 s.
    assert.equal(f.timeMs, Date.UTC(2024, 0, 15, 10, 50, 30, 75));
    assert.equal(f.durationMs, 696);
    near(f.energyJ, 3.252838435606867e-13, 1e-20);
    near(f.areaM2, 806958632.375, 1);
    assert.equal(f.quality, 0);
    near(glm.flashes[3].energyJ, 3.982835501168193e-13, 1e-20);
    near(glm.flashes[3].areaM2, 1747901697.28125, 1);
    assert.ok(glm.flashes.every((x) => x.timeMs >= glm.startMs && x.timeMs < glm.endMs));
});

test('a file with no flashes answers an empty list', async () => {
    const glm = await readGlmFlashes(source('glm-g18-20240151004400-empty.nc.gz'));
    assert.equal(glm.satellite, 'G18');
    assert.equal(glm.startMs, Date.UTC(2024, 0, 15, 10, 4, 40));
    assert.deepEqual(glm.flashes, []);
});

test('reads 1-D integer datasets raw, with the sign the file declares', async () => {
    const src = source('glm-g18-20240151050200.nc.gz');
    const file = await Hdf5File.open(src);
    const links = await file.links();
    const offsets = await file.dataset(links.get('flash_time_offset_of_first_event'));
    assert.deepEqual([offsets.type.cls, offsets.type.size, offsets.type.signed], [0, 2, true]);
    const raw = await file.numbers(offsets);
    assert.equal(raw.length, 6);
    // Stored as int16 marked _Unsigned: 10.07 s is code 39517, which reads back as 39517 - 65536.
    assert.equal(raw[0], 39517 - 65536);
    const time = await file.numbers(await file.dataset(links.get('product_time')));
    assert.equal(time.length, 1);
    await assert.rejects(file.numbers(await file.dataset(links.get('flash_lat')).then((d) => ({ ...d, dims: [2, 3] }))), /1-D/);
});

test('parses CF seconds-since units and rejects anything else', () => {
    assert.equal(cfSecondsEpoch('seconds since 2024-01-15 10:50:20.000'), Date.UTC(2024, 0, 15, 10, 50, 20));
    assert.equal(cfSecondsEpoch('seconds since 2000-01-01 12:00:00'), Date.UTC(2000, 0, 1, 12));
    assert.throws(() => cfSecondsEpoch('days since 2000-01-01'), /seconds since/);
});

test('counts flashes on a grid, leaving out those outside it', () => {
    const grid = { west: -100, south: 30, stepDeg: 1, cols: 3, rows: 2 };
    const counts = glmFlashCounts(
        [
            { lat: 30.5, lon: -99.5 },
            { lat: 30.9, lon: -99.1 },
            { lat: 31.5, lon: -97.5 },
            { lat: 29.9, lon: -99.5 },
            { lat: 31.5, lon: -96.9 },
        ],
        grid,
    );
    assert.deepEqual([...counts], [2, 0, 0, 0, 0, 1]);
});
