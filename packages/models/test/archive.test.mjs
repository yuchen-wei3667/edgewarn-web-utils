import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getDataset,
    cycleInitsBetween,
    cycleInitsOnDay,
    listRunsBetween,
    modelRunTimeListing,
    modelArchiveCovers,
    modelArchiveStartMs,
    runId,
    snapRunStep,
    formatRunStep,
} from '@edgewarn/web-utils/models';

const hrrr = getDataset('hrrr');
const gfs = getDataset('gfs');
const H = 3_600_000;
const at = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);

/** An archive where every HRRR run in `complete` is fully out and every other run is missing. */
function hrrrArchive(complete) {
    const asked = [];
    const probe = async (url) => {
        const m = /hrrr\.(\d{8})\/conus\/hrrr\.t(\d{2})z\.wrf(sfc|prs)f(\d{2})\.grib2\.idx$/.exec(url);
        assert.ok(m, url);
        const init = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6), +m[2]);
        asked.push(init);
        return complete.has(init) ? 'yes' : 'no';
    };
    return { probe, asked };
}

test('archive starts come from the config and rule out earlier runs', () => {
    assert.equal(modelArchiveStartMs(hrrr), at(2014, 7, 30));
    assert.equal(modelArchiveStartMs(gfs), at(2021, 1, 1));
    assert.equal(modelArchiveStartMs(getDataset('rap')), null);
    assert.equal(modelArchiveCovers(hrrr, at(2014, 7, 29, 23)), false);
    assert.equal(modelArchiveCovers(hrrr, at(2014, 7, 30, 18)), true);
    assert.equal(modelArchiveCovers(getDataset('rap'), at(1990, 1, 1)), true);
    assert.equal(modelArchiveCovers(hrrr, Number.NaN), false);
});

test('cycles of any date come from the cycle hours, without requests', () => {
    assert.deepEqual(cycleInitsOnDay(gfs, at(2024, 4, 28, 3)), [0, 6, 12, 18].map((h) => at(2024, 4, 28, h)));
    assert.equal(cycleInitsOnDay(hrrr, at(2024, 4, 28)).length, 24);
    assert.deepEqual(cycleInitsBetween(gfs, at(2024, 4, 27, 13), at(2024, 4, 28, 0)), [at(2024, 4, 27, 18), at(2024, 4, 28, 0)]);
    assert.deepEqual(cycleInitsBetween(gfs, at(2020, 12, 31), at(2021, 1, 1, 5)), [at(2021, 1, 1, 0)], 'nothing before the archive');
    assert.throws(() => cycleInitsBetween(hrrr, at(2024, 1, 1), at(2024, 3, 1)), /more than 800 cycles/);
    assert.throws(() => cycleInitsBetween(hrrr, 1, 0), /ends before/);
    assert.throws(() => cycleInitsBetween(hrrr, 0, Infinity), /not finite/);
});

test('runs of an archived date list with their published steps and skip missing ones', async () => {
    const complete = new Set([at(2024, 4, 28, 0), at(2024, 4, 28, 1), at(2024, 4, 28, 3)]);
    const { probe } = hrrrArchive(complete);
    const runs = await listRunsBetween(hrrr, at(2024, 4, 28, 0), at(2024, 4, 28, 3), probe, { concurrency: 2 });
    assert.deepEqual(runs.map((r) => [runId(r.initMs), r.maxSteps, r.published]), [
        ['2024042800', 48, 49],
        ['2024042801', 18, 19],
        ['2024042803', 18, 19],
    ]);
    const all = await listRunsBetween(hrrr, at(2024, 4, 28, 0), at(2024, 4, 28, 3), probe, { includeMissing: true });
    assert.equal(all.length, 4);
    assert.equal(all[2].published, 0);
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(listRunsBetween(hrrr, at(2024, 4, 28), at(2024, 4, 28, 3), probe, { signal: ctrl.signal }), {
        name: 'AbortError',
    });
});

test('runs list as a time listing with YYYYMMDDHH ids', async () => {
    const { probe } = hrrrArchive(new Set([at(2024, 4, 28, 12)]));
    const listing = modelRunTimeListing(hrrr, probe);
    assert.equal(listing.source, 'model:hrrr');
    const frames = await listing.list({ startMs: at(2024, 4, 28, 11), endMs: at(2024, 4, 28, 13) });
    assert.deepEqual(frames.map((f) => [f.id, f.timeMs]), [['2024042812', at(2024, 4, 28, 12)]]);
});

const run = (initMs, published, maxSteps = 18) => ({ initMs, published, maxSteps });

test('a valid time snaps to the newest run with a step at or before it, with the lead and offset', () => {
    const runs = [run(at(2024, 4, 28, 0), 49, 48), run(at(2024, 4, 28, 3), 19)];
    const s = snapRunStep(hrrr, runs, at(2024, 4, 28, 3, 24));
    assert.equal(s.run.initMs, at(2024, 4, 28, 3));
    assert.equal(s.minutes, 0);
    assert.equal(s.offsetMs, -24 * 60_000);
    assert.equal(formatRunStep(s.run.initMs, s.minutes), 'F00 from 03Z');
    const later = snapRunStep(hrrr, runs, at(2024, 4, 28, 6));
    assert.equal(formatRunStep(later.run.initMs, later.minutes), 'F03 from 03Z');
    assert.equal(later.offsetMs, 0);
});

test('a lead limit, an unpublished step or a time before every run moves the snap or refuses it', () => {
    const runs = [run(at(2024, 4, 28, 0), 49, 48), run(at(2024, 4, 28, 3), 3)];
    const partial = snapRunStep(hrrr, runs, at(2024, 4, 28, 6));
    assert.equal(formatRunStep(partial.run.initMs, partial.minutes), 'F06 from 00Z', 'the 03Z run has only F00 to F02 out');
    const skipAnalysis = snapRunStep(hrrr, runs, at(2024, 4, 28, 3, 10), { minLeadMinutes: 60 });
    assert.equal(formatRunStep(skipAnalysis.run.initMs, skipAnalysis.minutes), 'F03 from 00Z');
    assert.equal(snapRunStep(hrrr, runs, at(2024, 4, 28, 6), { maxLeadMinutes: 0 }), null);
    assert.equal(snapRunStep(hrrr, runs, at(2024, 4, 27, 23)), null);
    assert.equal(snapRunStep(hrrr, [run(at(2024, 4, 28, 0), 1)], at(2024, 4, 28, 1, 30)), null, 'too far past the last step out');
    assert.equal(snapRunStep(hrrr, [run(at(2024, 4, 28, 0), 1)], at(2024, 4, 28, 1, 30), { maxOffsetMs: 2 * H }).minutes, 0);
});

test('run labels pad to three digits past 99 hours and show sub-hourly minutes', () => {
    assert.equal(formatRunStep(at(2024, 4, 28, 12), 120 * 60), 'F120 from 12Z');
    assert.equal(formatRunStep(at(2024, 4, 28, 6), 75), 'F01:15 from 06Z');
});
