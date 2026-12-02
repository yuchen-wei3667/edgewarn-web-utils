import test from 'node:test';
import assert from 'node:assert/strict';
import {
    OBS_SOURCES,
    PRODUCT_SOURCES,
    CLIMATE_SOURCES,
    dayToMs,
    archiveCovers,
    isCorsReadable,
    healthPolicyFor,
    validateDataSources,
} from '@edgewarn/web-utils/net';

const entry = (over = {}) => ({
    id: 'x',
    label: 'X',
    kind: 'obs',
    provider: 'p',
    origin: 'https://example.invalid',
    history: true,
    archiveStart: '2020-10-14',
    archiveEnd: '2021-01-01',
    corsVerifiedOn: '2026-12-01',
    listing: 'daily',
    cadenceMs: 1,
    latencyMs: 0,
    attribution: 'a',
    ...over,
});

test('days parse as UTC midnights and impossible days are rejected', () => {
    assert.equal(dayToMs('2020-10-14'), Date.UTC(2020, 9, 14));
    assert.ok(Number.isNaN(dayToMs('2021-02-30')));
    assert.ok(Number.isNaN(dayToMs('20201014')));
});

test('an archive covers whole UTC days from its start through its end', () => {
    const e = entry();
    assert.equal(archiveCovers(e, Date.UTC(2020, 9, 13, 23, 59)), false);
    assert.equal(archiveCovers(e, Date.UTC(2020, 9, 14)), true);
    assert.equal(archiveCovers(e, Date.UTC(2021, 0, 1, 23, 59)), true);
    assert.equal(archiveCovers(e, Date.UTC(2021, 0, 2)), false);
    assert.equal(archiveCovers(entry({ archiveEnd: null }), Date.UTC(2030, 0, 1)), true);
    assert.equal(archiveCovers(entry({ archiveStart: null }), 0), true, 'a start that varies by station rules nothing out');
    assert.equal(archiveCovers(entry({ history: false }), Date.UTC(2020, 11, 1)), false);
    assert.equal(archiveCovers(e, Number.NaN), false);
});

test('CORS readability and the health policy come from the entry', () => {
    assert.equal(isCorsReadable(entry()), true);
    assert.equal(isCorsReadable(entry({ corsVerifiedOn: null })), false);
    assert.deepEqual(healthPolicyFor(entry({ cadenceMs: 5, latencyMs: 2 })), { cadenceMs: 5, latencyMs: 2 });
});

test('validation names every problem in a list of entries', () => {
    const today = Date.UTC(2026, 11, 1);
    assert.deepEqual(validateDataSources([entry()], today), []);
    const problems = validateDataSources(
        [
            entry(),
            entry(),
            entry({ id: 'd', archiveStart: '2021-13-01', corsVerifiedOn: '2027-01-01' }),
            entry({ id: 'r', archiveStart: '2022-01-01', archiveEnd: '2021-01-01', cadenceMs: 0, latencyMs: -1 }),
            entry({ id: 'h', history: false, origin: 'http://insecure.invalid' }),
        ],
        today,
    );
    assert.deepEqual(problems, [
        'x: duplicate id',
        'd: archiveStart is not a YYYY-MM-DD day',
        'd: CORS check is dated in the future',
        'r: archive ends before it starts',
        'r: cadence must be positive',
        'r: latency must not be negative',
        'h: a source without history has no archive dates',
        'h: origin must be https',
    ]);
});

test('the observation entries are sound, and only ISD and GHCNh are read without a proxy', () => {
    assert.deepEqual(validateDataSources(OBS_SOURCES), []);
    assert.deepEqual(OBS_SOURCES.filter(isCorsReadable).map((e) => e.id), ['isd', 'ghcnh']);
});

test('the product archive entry is sound and reads through a proxy', () => {
    assert.deepEqual(validateDataSources(PRODUCT_SOURCES), []);
    assert.deepEqual(PRODUCT_SOURCES.filter(isCorsReadable), []);
});

test('the normals entry is sound, covers any date and reads without a proxy', () => {
    assert.deepEqual(validateDataSources(CLIMATE_SOURCES), []);
    assert.equal(archiveCovers(CLIMATE_SOURCES[0], Date.UTC(1950, 0, 1)), true);
    assert.deepEqual(CLIMATE_SOURCES.filter(isCorsReadable).map((e) => e.id), ['normals']);
});
