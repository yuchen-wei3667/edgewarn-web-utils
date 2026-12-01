import test from 'node:test';
import assert from 'node:assert/strict';
import {
    emptySourceHealth,
    recordListingSuccess,
    recordListingFailure,
    recordFrames,
    readSourceHealth,
} from '@edgewarn/web-utils/time';

const MIN = 60_000;
const HOUR = 60 * MIN;
// An hourly model that publishes about 50 minutes after its cycle.
const hourly = { cadenceMs: HOUR, latencyMs: 50 * MIN };

test('a fresh record is unknown until a listing succeeds', () => {
    const h = emptySourceHealth('hrrr');
    assert.deepEqual(readSourceHealth(h, 0, hourly), { state: 'unknown', ageMs: null, overdueMs: 0 });
    const once = recordListingFailure(h, 10, new Error('HTTP 503'));
    assert.equal(readSourceHealth(once, 10, hourly).state, 'unknown');
    assert.equal(once.lastError, 'HTTP 503');
});

test('the newest frame age reads ok, then late, then stale', () => {
    const now = 12 * HOUR;
    const h = recordFrames(emptySourceHealth('hrrr'), now, [{ timeMs: 11 * HOUR }, { timeMs: 10 * HOUR }, { timeMs: Number.NaN }]);
    assert.equal(h.newestGoodMs, 11 * HOUR);
    assert.deepEqual(readSourceHealth(h, now, hourly), { state: 'ok', ageMs: HOUR, overdueMs: 0 });
    const late = readSourceHealth(h, 13.5 * HOUR, hourly);
    assert.equal(late.state, 'late');
    assert.equal(late.overdueMs, 2.5 * HOUR - (50 * MIN + 1.5 * HOUR));
    assert.equal(readSourceHealth(h, 16 * HOUR, hourly).state, 'stale');
});

test('a late feed that still answers is late, not failing; two failures in a row are failing', () => {
    let h = recordListingSuccess(emptySourceHealth('goes'), 0, 0);
    h = recordListingFailure(h, 5 * MIN, 'timeout');
    const policy = { cadenceMs: 5 * MIN };
    assert.equal(readSourceHealth(h, 5 * MIN, policy).state, 'ok');
    h = recordListingFailure(h, 6 * MIN, 'timeout');
    assert.equal(h.consecutiveFailures, 2);
    assert.equal(readSourceHealth(h, 6 * MIN, policy).state, 'failing');
    assert.equal(readSourceHealth(h, 6 * MIN, { ...policy, failingAfter: 3 }).state, 'ok');
    h = recordListingSuccess(h, 7 * MIN, 6 * MIN);
    assert.equal(h.consecutiveFailures, 0);
    assert.equal(h.lastError, 'timeout', 'the last failure stays on record');
    assert.equal(readSourceHealth(h, 7 * MIN, policy).state, 'ok');
});

test('an empty listing reads empty, and an older frame never rewinds the newest good time', () => {
    const empty = recordFrames(emptySourceHealth('mrms'), 0, []);
    assert.equal(readSourceHealth(empty, 0, { cadenceMs: MIN }).state, 'empty');
    const h = recordListingSuccess(recordListingSuccess(empty, 1, 100), 2, 50);
    assert.equal(h.newestGoodMs, 100);
    assert.equal(recordListingSuccess(h, 3, null).newestGoodMs, 100);
});
