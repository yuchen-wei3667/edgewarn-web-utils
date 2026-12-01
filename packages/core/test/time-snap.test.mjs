import test from 'node:test';
import assert from 'node:assert/strict';
import { snapToFrame, snapAll, formatSnapOffset } from '@edgewarn/web-utils/time';

const MIN = 60_000;
const frames = [0, 5, 10, 20].map((m) => ({ id: `t${m}`, timeMs: m * MIN, item: m }));

test('nearest snapping returns the frame, its index and its offset from the clock', () => {
    assert.deepEqual(snapToFrame(frames, 6 * MIN), { frame: frames[1], index: 1, offsetMs: -1 * MIN });
    assert.deepEqual(snapToFrame(frames, 9 * MIN), { frame: frames[2], index: 2, offsetMs: MIN });
    assert.equal(snapToFrame(frames, 15 * MIN).frame.id, 't10', 'a tie goes to the older frame');
    assert.equal(snapToFrame(frames, 10 * MIN).offsetMs, 0);
    assert.equal(snapToFrame(frames, -5 * MIN).frame.id, 't0');
    assert.equal(snapToFrame(frames, 99 * MIN).frame.id, 't20');
});

test('before and after snapping never cross the clock', () => {
    assert.equal(snapToFrame(frames, 9 * MIN, { mode: 'before' }).frame.id, 't5');
    assert.equal(snapToFrame(frames, 10 * MIN, { mode: 'before' }).frame.id, 't10');
    assert.equal(snapToFrame(frames, -1, { mode: 'before' }), null);
    assert.equal(snapToFrame(frames, 6 * MIN, { mode: 'after' }).frame.id, 't10');
    assert.equal(snapToFrame(frames, 21 * MIN, { mode: 'after' }), null);
});

test('a frame too far from the clock or an empty list snaps to nothing', () => {
    assert.equal(snapToFrame(frames, 15 * MIN, { maxOffsetMs: 4 * MIN }), null);
    assert.equal(snapToFrame(frames, 15 * MIN, { maxOffsetMs: 5 * MIN }).frame.id, 't10');
    assert.equal(snapToFrame([], 0), null);
    assert.equal(snapToFrame(frames, Number.NaN), null);
});

test('every source snaps to one clock with its own options', () => {
    const out = snapAll({ radar: frames, obs: frames, empty: [] }, 9 * MIN, (s) => (s === 'obs' ? { mode: 'before' } : {}));
    assert.equal(out.radar.frame.id, 't10');
    assert.equal(out.obs.frame.id, 't5');
    assert.equal(out.empty, null);
    assert.equal(snapAll({ radar: frames }, 9 * MIN).radar.frame.id, 't10');
});

test('offset labels read in minutes and hours', () => {
    assert.equal(formatSnapOffset(20_000), '0 min');
    assert.equal(formatSnapOffset(-4 * MIN), '-4 min');
    assert.equal(formatSnapOffset(65 * MIN), '+1 h 05 min');
    assert.equal(formatSnapOffset(Number.NaN), '');
});
