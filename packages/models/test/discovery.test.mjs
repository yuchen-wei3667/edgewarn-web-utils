import test from 'node:test';
import assert from 'node:assert/strict';
import {
    countPublishedSteps, findNewestRun, HOUR_MS, isRunComplete, listRecentRuns, makeRangeProbe, modelFileUrl,
    probeSearch, runKey,
} from '../dist/listing.js';
import { getDataset } from '../dist/datasets.js';

/** An in-memory run memory, as a caller injects one. */
function runMemory() {
    const runs = new Map(), multiPage = new Set();
    return {
        getRun: (key) => runs.get(key),
        setRun: (key, info) => {
            const held = runs.get(key);
            runs.set(key, held && held.published > info.published ? { ...info, published: held.published } : info);
        },
        isMultiPageDataset: (id) => multiPage.has(id),
        markMultiPageDataset: (id) => multiPage.add(id),
    };
}

const T = (s) => Date.parse(s);
const hrrr = getDataset('hrrr');
const ukmo = getDataset('ukmo-global');
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** The search this replaced: binary search over positions, seeded the same way. */
async function binarySearch(indices, knownAtLeast, exists) {
    let lo = -1;
    for (let k = 0; k < indices.length && indices[k] < knownAtLeast; k++) lo = k;
    if (lo < 0) {
        if (!indices.length || !(await exists(indices[0]))) return 0;
        lo = 0;
    }
    let hi = indices.length;
    while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (await exists(indices[mid])) lo = mid; else hi = mid;
    }
    return indices[lo] + 1;
}

/** `exists` over positions below `count`, counting rounds: calls issued while none is outstanding start a new one. */
function counted(indices, count) {
    const state = { rounds: 0, probes: 0, outstanding: 0, widest: 0 };
    const round = { open: false };
    const exists = async (index) => {
        if (!round.open) { round.open = true; state.rounds++; queueMicrotask(() => { round.open = false; }); }
        state.probes++;
        state.outstanding++;
        state.widest = Math.max(state.widest, state.outstanding);
        await Promise.resolve();
        state.outstanding--;
        return indices.indexOf(index) < count;
    };
    return { exists, state };
}

test('probeSearch finds what binary search finds, for every run length, count, fanout and seed', async () => {
    for (const n of [...Array.from({ length: 24 }, (_, i) => i + 1), 40, 60, 89, 120]) {
        const indices = Array.from({ length: n }, (_, i) => i * 3 + (i > 4 ? 1 : 0)); // gaps, as in a model whose steps thin out
        for (let count = 0; count <= n; count++) {
            const truth = count === 0 ? 0 : indices[count - 1] + 1;
            for (const fanout of [1, 2, 8]) {
                for (const seed of new Set([0, 1, Math.floor(truth / 2), truth])) {
                    if (seed > truth) continue;
                    const old = await binarySearch(indices, seed, counted(indices, count).exists);
                    const found = await probeSearch(indices, seed, counted(indices, count).exists, fanout);
                    assert.equal(found, old, `n=${n} count=${count} fanout=${fanout} seed=${seed}`);
                    assert.equal(found, truth);
                }
            }
        }
    }
});

test('probeSearch takes few rounds: three for a cold 80-step run, one when seeded at the truth', async () => {
    const indices = Array.from({ length: 80 }, (_, i) => i);
    for (const count of [0, 1, 37, 79, 80]) {
        const cold = counted(indices, count);
        await probeSearch(indices, 0, cold.exists, 8);
        assert.ok(cold.state.rounds <= 3, `count ${count}: ${cold.state.rounds} rounds`);
        assert.ok(cold.state.widest <= 10, 'a round asks at most fanout + 2 positions');
    }
    for (const count of [1, 37, 79]) {
        const seeded = counted(indices, count);
        assert.equal(await probeSearch(indices, count, seeded.exists, 8), count);
        assert.equal(seeded.state.rounds, 1, `seeded at ${count}`);
    }
    const complete = counted(indices, 80);
    assert.equal(await probeSearch(indices, 80, complete.exists, 8), 80);
    assert.equal(complete.state.probes, 0, 'a run seeded as complete asks nothing');
});

test('probeSearch at the shipped fanout keeps a round within the connections a browser opens per host', async () => {
    const indices = Array.from({ length: 89 }, (_, i) => i);
    const run = counted(indices, 40);
    await probeSearch(indices, 0, run.exists, 2);
    assert.ok(run.state.widest <= 3, `${run.state.widest} positions a round`);
});

const HRRR_URL = /hrrr\.(\d{8})\/conus\/hrrr\.t(\d{2})z\.wrf(sfc|prs|subh)f(\d{2})\.grib2\.idx$/;
/** A bucket of HRRR runs (init ms -> steps out) that answers after `delay` ms and records which cycles are being asked at once. */
function slowBucket(runs, delay = 5) {
    const log = { asked: [], inflightCycles: new Set(), widest: 0, aborted: 0, started: [] };
    const probe = async (url, signal) => {
        const m = HRRR_URL.exec(url);
        const init = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6), +m[2]);
        log.started.push(init);
        log.inflightCycles.add(init);
        log.widest = Math.max(log.widest, log.inflightCycles.size);
        await tick(delay);
        if (signal?.aborted) log.aborted++;
        log.asked.push(init);
        return Number(m[4]) < (runs.get(init) ?? 0);
    };
    return { probe, log };
}

test('three candidate cycles are asked at once and the newest one that is out wins', async () => {
    const now = T('2026-09-12T18:50Z');
    const { probe, log } = slowBucket(new Map([[T('2026-09-12T18:00Z'), 5]]));
    const run = await findNewestRun(now, probe, undefined, hrrr);
    assert.deepEqual(run, { initMs: T('2026-09-12T18:00Z'), maxSteps: 48, published: 5 });
    assert.equal(log.widest, 3);
});

test('a newer cycle that is not out yields to the older one, and cycles past the answer are stopped', async () => {
    const now = T('2026-09-12T18:50Z');
    const { probe, log } = slowBucket(new Map([[T('2026-09-12T17:00Z'), 4], [T('2026-09-12T16:00Z'), 19]]));
    const run = await findNewestRun(now, probe, undefined, hrrr);
    assert.equal(run.initMs, T('2026-09-12T17:00Z'));
    assert.equal(run.published, 4);
    const before = log.started.length;
    await tick(40);
    assert.equal(log.started.length, before, 'the third cycle starts no further rounds once the answer is known');
});

test('an aborted search rejects instead of answering', async () => {
    const now = T('2026-09-12T18:50Z');
    const controller = new AbortController();
    const probe = async (_url, signal) => { await tick(5); signal?.throwIfAborted(); return true; };
    const pending = findNewestRun(now, probe, controller.signal, hrrr);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
});

/** The Met Office bucket: `out` holds the object URLs that exist; every probe records what else was in flight. */
function metOffice(out, delay = 3) {
    const log = { urls: [], inflight: 0, widest: 0, cycles: new Set(), widestCycles: 0 };
    const fetch = async (url) => {
        log.urls.push(url);
        log.inflight++;
        log.widest = Math.max(log.widest, log.inflight);
        const cycle = /\/(\d{8}T\d{4}Z)\//.exec(url)[1];
        log.cycles.add(cycle);
        log.widestCycles = Math.max(log.widestCycles, log.cycles.size);
        await tick(delay);
        log.inflight--;
        if (!log.inflight) log.cycles.clear();
        return new Response(null, { status: out.has(url) ? 206 : 404 });
    };
    return { probe: makeRangeProbe({ fetch }), log };
}

test('a NetCDF run asks one cycle at a time, and both files of a step together', async () => {
    const initMs = T('2026-09-12T12:00Z');
    const out = new Set();
    for (const file of ukmo.files) for (let h = 0; h <= 20; h++) out.add(modelFileUrl(ukmo, initMs, file, h));
    const { probe, log } = metOffice(out);
    const run = await findNewestRun(initMs + 5 * 60_000, probe, undefined, ukmo);
    assert.equal(run.published, 21);
    assert.equal(log.widestCycles, 1, 'one cycle at a time');
    assert.ok(log.widest >= 2, 'the two files of a step are probed together');
    assert.ok(log.widest <= 6, `${log.widest} probes in flight stay within a browser's six connections per host`);
});

test('finished counts only: a NetCDF search returns once, with the count it finished at', async () => {
    const initMs = T('2026-09-12T12:00Z');
    const out = new Set();
    for (const file of ukmo.files) for (let h = 0; h <= 30; h++) out.add(modelFileUrl(ukmo, initMs, file, h));
    out.delete(modelFileUrl(ukmo, initMs, ukmo.files[1], 30)); // the second file lags by one step
    const { probe } = metOffice(out);
    const run = await findNewestRun(initMs, probe, undefined, ukmo);
    assert.equal(run.published, 30);
});

test('a run counts as complete only at its last step', () => {
    const full = { initMs: 0, maxSteps: 18, published: 19 };
    assert.equal(isRunComplete(full), true);
    assert.equal(isRunComplete({ ...full, published: 18 }), false);
    assert.equal(isRunComplete({ ...full, published: 0 }), false);
});

test('listing recent runs asks nothing for a complete run and searches an incomplete one from its seed', async () => {
    const storm = 'listing-test';
    const memory = runMemory();
    const { getRun, setRun } = memory;
    const newest = { initMs: T('2026-08-12T18:00Z'), maxSteps: 18, published: 12 };
    const complete = T('2026-08-12T17:00Z'), partial = T('2026-08-12T16:00Z'), fresh = T('2026-08-12T15:00Z');
    setRun(runKey('hrrr', storm, complete), { initMs: complete, maxSteps: 18, published: 19 });
    setRun(runKey('hrrr', storm, partial), { initMs: partial, maxSteps: 18, published: 6 });
    const asked = [];
    const probe = async (url) => {
        const m = HRRR_URL.exec(url);
        const init = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6), +m[2]);
        asked.push([init, Number(m[4])]);
        return Number(m[4]) < (init === partial ? 10 : init === fresh ? 3 : 0);
    };
    const runs = await listRecentRuns(newest, 4, probe, undefined, hrrr, { storm, runs: memory });
    assert.deepEqual(runs.map((r) => r.published), [12, 19, 10, 3]);
    assert.equal(asked.some(([init]) => init === complete), false, 'a complete run is not asked again');
    assert.ok(asked.filter(([init]) => init === partial).every(([, step]) => step >= 6), 'the partial run is searched from its seed');
    assert.equal(getRun(runKey('hrrr', storm, partial)).published, 10);
    assert.equal(getRun(runKey('hrrr', storm, fresh)).published, 3);
});

test('a probed run is counted from a seed without asking the steps below it', async () => {
    const initMs = T('2026-08-13T12:00Z');
    const asked = [];
    const probe = async (url) => { const step = Number(HRRR_URL.exec(url)[4]); asked.push(step); return step < 9; };
    assert.equal(await countPublishedSteps(hrrr, initMs, probe, undefined, 7), 9);
    assert.ok(asked.every((step) => step >= 6), `asked ${asked}`);
    assert.equal(HOUR_MS, 3_600_000);
});

test('a failing candidate stops its sibling probes', async () => {
    const now = T('2026-09-12T18:50Z');
    let abortedSiblings = 0;
    const probe = async (url, signal) => {
        const init = HRRR_URL.exec(url)[2];
        if (init === '18') return 'error';
        await tick(10);
        if (signal?.aborted) abortedSiblings++;
        return false;
    };
    await assert.rejects(findNewestRun(now, probe, undefined, hrrr));
    await tick(30);
    assert.ok(abortedSiblings >= 1, 'siblings saw their signal abort');
});

/** A bucket whose listing of a run spans `pages` pages; records which cycles' listings were fetched. */
function pagedBucket(runs, pages) {
    const log = { listed: [] };
    const fetch = async (input) => {
        const url = new URL(String(input));
        const prefix = url.searchParams.get('prefix');
        const m = /hrrr\.(\d{8})\/conus\/hrrr\.t(\d{2})z/.exec(prefix);
        const init = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6), +m[2]);
        const page = Number(url.searchParams.get('continuation-token') ?? 0);
        log.listed.push(init);
        const out = runs.get(init) ?? 0;
        const keys = [];
        for (let h = 0; h < out; h++) for (const file of hrrr.files) keys.push(new URL(modelFileUrl(hrrr, init, file, h) + '.idx').pathname.slice(1));
        const slice = keys.filter((_, i) => i % pages === page);
        const body = `<ListBucketResult>${slice.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}<IsTruncated>${page < pages - 1}</IsTruncated>${page < pages - 1 ? `<NextContinuationToken>${page + 1}</NextContinuationToken>` : ''}</ListBucketResult>`;
        return new Response(body, { status: 200 });
    };
    return { probe: makeRangeProbe({ fetch }), log };
}

test('a model whose run listing spans several pages is learned, then asked one cycle at a time', async () => {
    const memory = runMemory();
    const now = T('2026-09-12T18:50Z');
    const runs = new Map([[T('2026-09-12T18:00Z'), 3]]);
    const { probe, log } = pagedBucket(runs, 2);
    const first = await findNewestRun(now, probe, undefined, hrrr, { runs: memory });
    assert.equal(first.published, 3);
    assert.equal(memory.isMultiPageDataset('hrrr'), true, 'the run memory is told');
    // The first search had no way to know; the second asks the newest cycle first and stops there.
    log.listed.length = 0;
    const second = await findNewestRun(now, probe, undefined, hrrr, { runs: memory });
    assert.equal(second.published, 3);
    assert.deepEqual([...new Set(log.listed)], [T('2026-09-12T18:00Z')], 'older cycles are not listed once the newest answers');
});

test('a number for the newest-run options is still the lookback in hours', async () => {
    const now = T('2026-09-12T18:50Z');
    const { probe } = slowBucket(new Map([[T('2026-09-12T15:00Z'), 2]]));
    assert.equal(await findNewestRun(now, probe, undefined, hrrr, 2), null);
    assert.equal((await findNewestRun(now, probe, undefined, hrrr, 3)).initMs, T('2026-09-12T15:00Z'));
});
