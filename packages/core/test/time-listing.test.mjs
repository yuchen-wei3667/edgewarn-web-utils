import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DAY_MS,
    normalizeFrames,
    framesInRange,
    utcDaysInRange,
    dailyTimeListing,
    staticTimeListing,
} from '@edgewarn/web-utils/time';

const at = (d, h, m = 0) => Date.UTC(2024, 3, d, h, m);

test('frames come back oldest first with one per id and no invalid times', () => {
    const frames = normalizeFrames([
        { id: 'b', timeMs: at(28, 3), item: 1 },
        { id: 'a', timeMs: at(28, 2), item: 2 },
        { id: 'b', timeMs: at(28, 3), item: 3 },
        { id: 'x', timeMs: Number.NaN, item: 4 },
    ]);
    assert.deepEqual(frames.map((f) => [f.id, f.item]), [['a', 2], ['b', 3]]);
    assert.deepEqual(framesInRange(frames, { startMs: at(28, 3), endMs: at(28, 3) }).map((f) => f.id), ['b']);
});

test('a range covers every UTC day it touches and refuses a reversed or oversized range', () => {
    const days = utcDaysInRange({ startMs: at(27, 23, 30), endMs: at(29, 0, 10) });
    assert.deepEqual(days.map((d) => d.toISOString().slice(0, 10)), ['2024-04-27', '2024-04-28', '2024-04-29']);
    assert.equal(utcDaysInRange({ startMs: at(28, 0), endMs: at(28, 0) }).length, 1);
    assert.throws(() => utcDaysInRange({ startMs: at(28, 1), endMs: at(28, 0) }), /ends before/);
    assert.throws(() => utcDaysInRange({ startMs: 0, endMs: Infinity }), /not finite/);
    assert.throws(() => utcDaysInRange({ startMs: 0, endMs: 40 * DAY_MS }), /more than 31 days/);
    assert.equal(utcDaysInRange({ startMs: 0, endMs: 40 * DAY_MS }, 41).length, 41);
});

test('a daily listing lists each day once, keeps the range and drops untimed records', async () => {
    const asked = [];
    const listing = dailyTimeListing({
        source: 'radar:KTLX',
        listDay: async (day) => {
            asked.push(day.toISOString().slice(0, 10));
            const base = day.getTime();
            return [`${base + 1_000}`, `${base + 23 * 3_600_000}`, 'bad'];
        },
        timeOf: (key) => (key === 'bad' ? null : Number(key)),
        idOf: (key) => key,
    });
    assert.equal(listing.source, 'radar:KTLX');
    const frames = await listing.list({ startMs: at(27, 12), endMs: at(28, 12) });
    assert.deepEqual(asked, ['2024-04-27', '2024-04-28']);
    assert.deepEqual(frames.map((f) => new Date(f.timeMs).toISOString()), ['2024-04-27T23:00:00.000Z', '2024-04-28T00:00:01.000Z']);
});

test('a daily listing stops when its signal aborts', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const listing = dailyTimeListing({ source: 's', listDay: async () => [], timeOf: () => 0, idOf: () => '' });
    await assert.rejects(listing.list({ startMs: 0, endMs: 0 }, { signal: ctrl.signal }), { name: 'AbortError' });
});

test('a static listing answers range questions over frames in hand', async () => {
    const listing = staticTimeListing('obs', [
        { id: '2', timeMs: 2, item: null },
        { id: '1', timeMs: 1, item: null },
    ]);
    assert.deepEqual((await listing.list({ startMs: 0, endMs: 1 })).map((f) => f.id), ['1']);
});
