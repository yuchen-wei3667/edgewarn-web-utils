import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getDataset,
    dprogdtInits,
    dprogdtRunSet,
    longestLeadMinutes,
    modelStampSet,
    postageStampSet,
} from '@edgewarn/web-utils/models';

const hrrr = getDataset('hrrr');
const gefs = getDataset('gefs');
const at = (y, mo, d, h = 0) => Date.UTC(y, mo - 1, d, h);
const valid = at(2024, 4, 28, 0);
/** HRRR runs as a listing returns them: complete unless `published` says otherwise. */
const hrrrRun = (initMs, published) => {
    const maxSteps = hrrr.runSteps(new Date(initMs).getUTCHours());
    return { initMs, maxSteps, published: published ?? maxSteps + 1 };
};

test('finds the cycles whose runs reach a valid time, newest first', () => {
    assert.equal(longestLeadMinutes(hrrr), 48 * 60);
    const inits = dprogdtInits(hrrr, valid, { count: 6 });
    // Hourly cycles reach 18 h; the synoptic ones reach 48 h.
    assert.deepEqual(
        inits.map((t) => new Date(t).toISOString().slice(5, 13)),
        ['04-28T00', '04-27T23', '04-27T22', '04-27T21', '04-27T20', '04-27T19'],
    );
    const long = dprogdtInits(hrrr, valid, { count: 20, minLeadMinutes: 19 * 60 });
    assert.ok(long.every((t) => new Date(t).getUTCHours() % 6 === 0));
    assert.deepEqual(
        long.map((t) => (valid - t) / 3_600_000),
        [24, 30, 36, 42, 48],
    );
    assert.deepEqual(dprogdtInits(hrrr, valid, { maxLeadMinutes: 120 }).length, 3);
});

test('builds a dprog/dt set from the runs that are out', () => {
    const runs = [
        hrrrRun(at(2024, 4, 27, 12)),
        hrrrRun(at(2024, 4, 27, 18)),
        hrrrRun(at(2024, 4, 27, 23), 1), // only the analysis is out
        hrrrRun(at(2024, 4, 27, 6)),
        hrrrRun(at(2024, 4, 27, 13)), // an hourly cycle, which reaches 18 h
    ];
    const set = dprogdtRunSet(hrrr, runs, valid);
    assert.deepEqual(
        set.map((e) => e.label),
        ['F06 from 18Z', 'F11 from 13Z', 'F12 from 12Z', 'F18 from 06Z'],
    );
    assert.ok(set.every((e) => e.validMs === valid));
    assert.equal(dprogdtRunSet(hrrr, runs, valid, { count: 1 }).length, 1);
    assert.equal(dprogdtRunSet(hrrr, runs, valid, { maxLeadMinutes: 360 }).length, 1);
});

test('lays out ensemble members of the newest run at a valid time', () => {
    const runs = [at(2024, 4, 27, 12), at(2024, 4, 27, 18)].map((initMs) => ({
        initMs,
        maxSteps: 384,
        published: 385,
    }));
    const set = postageStampSet(gefs, runs, at(2024, 4, 28, 6));
    assert.equal(set.label, 'F12 from 18Z');
    assert.equal(set.stamps.length, 31);
    assert.deepEqual(set.stamps[0], { member: 0, label: 'Control' });
    assert.deepEqual(set.stamps[30], { member: 30, label: 'Member 30' });
    const some = postageStampSet(gefs, runs, at(2024, 4, 28, 6), { members: [3, 1, 99] });
    assert.deepEqual(
        some.stamps.map((s) => s.member),
        [3, 1],
    );
    assert.equal(postageStampSet(hrrr, [hrrrRun(valid)], valid), null);
    assert.equal(postageStampSet(gefs, runs, at(2024, 4, 27, 0)), null);
});

test('lines up several models at one valid time', () => {
    const stamps = modelStampSet(
        [
            { dataset: hrrr, runs: [hrrrRun(at(2024, 4, 27, 22)), hrrrRun(at(2024, 4, 27, 23), 1)] },
            { dataset: gefs, runs: [] },
        ],
        valid,
    );
    assert.deepEqual(
        stamps.map((s) => [s.datasetId, s.label]),
        [
            ['hrrr', 'HRRR F02 from 22Z'],
            ['gefs', null],
        ],
    );
});
