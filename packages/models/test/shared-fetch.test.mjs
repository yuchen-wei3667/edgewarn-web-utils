import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelFetcher } from '../dist/sources/fetcher.js';
import { ModelMessageCache } from '../dist/messageCache.js';
import { ModelCancelled } from '../dist/sources/errors.js';

const ranges = [{ url: 'https://source.test/frame', start: 0, end: 3 }, { url: 'https://source.test/frame', start: 4, end: 7 }];
const cache = () => new ModelMessageCache({ memoryBytes: 1e6, store: null });
function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

test('simultaneous resolutions share one adjacent-range GET and count its bytes once', async () => {
    const calls = [], progress = [[], []];
    const fetcher = new ModelFetcher({ cache: cache(), fetch: async (url, init) => {
        calls.push([url, init.headers.Range]);
        return new Response(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), { status: 206 });
    } });
    const results = await Promise.all(progress.map(events => fetcher.readRanges(ranges, undefined, (done, total) => events.push([done, total]))));
    assert.deepEqual(calls, [['https://source.test/frame', 'bytes=0-7']]);
    assert.equal(results.reduce((n, result) => n + result.fetched, 0), 8);
    assert.equal(fetcher.stats.bytesFetched, 8);
    for (const result of results) assert.deepEqual(result.bytes.map(bytes => [...bytes]), [[1, 2, 3, 4], [5, 6, 7, 8]]);
    for (const events of progress) assert.deepEqual(events.at(-1), [2, 2]);
    assert.equal((await fetcher.readRanges(ranges)).fetched, 0);
    assert.equal(calls.length, 1);
});

test('a cancelled owner cannot cancel another reader or consume its byte attribution', async () => {
    const started = deferred(), finish = deferred();
    let cancelled = false, calls = 0;
    const fetcher = new ModelFetcher({ cache: cache(), fetch: async () => {
        calls++; started.resolve(); await finish.promise;
        return new Response(new Uint8Array(8), { status: 206 });
    } });
    const owner = fetcher.readRanges(ranges, () => { if (cancelled) throw new ModelCancelled(); });
    const rejection = assert.rejects(owner, ModelCancelled);
    const other = fetcher.readRanges(ranges);
    await started.promise;
    cancelled = true;
    finish.resolve();
    await rejection;
    assert.equal((await other).fetched, 8);
    assert.equal(calls, 1);
});

test('queued shared reads start when the original owner cancels but another reader needs them', async () => {
    const occupied = deferred(), release = deferred();
    let cancelled = false, calls = 0;
    const fetcher = new ModelFetcher({ cache: cache(), concurrency: 1, fetch: async () => {
        calls++; return new Response(new Uint8Array(8), { status: 206 });
    } });
    const busy = fetcher.slot(async () => { occupied.resolve(); await release.promise; });
    await occupied.promise;
    const owner = fetcher.readRanges(ranges, () => { if (cancelled) throw new ModelCancelled(); });
    const rejection = assert.rejects(owner, ModelCancelled);
    const other = fetcher.readRanges(ranges);
    cancelled = true;
    release.resolve();
    await busy;
    await rejection;
    assert.equal((await other).fetched, 8);
    assert.equal(calls, 1);
});

test('a failed shared read rejects both callers and permits a fresh retry', async () => {
    let calls = 0;
    const fetcher = new ModelFetcher({ cache: cache(), fetch: async () => {
        calls++;
        return calls === 1 ? new Response(null, { status: 503 }) : new Response(new Uint8Array(8), { status: 206 });
    } });
    const results = await Promise.allSettled([fetcher.readRanges(ranges), fetcher.readRanges(ranges)]);
    assert.ok(results.every(result => result.status === 'rejected' && result.reason.status === 503));
    assert.equal(calls, 1);
    assert.equal((await fetcher.readRanges(ranges)).fetched, 8);
    assert.equal(calls, 2);
});

test('different objects are fetched independently', async () => {
    let calls = 0;
    const fetcher = new ModelFetcher({ cache: cache(), fetch: async () => {
        calls++; return new Response(new Uint8Array(8), { status: 206 });
    } });
    await Promise.all([fetcher.readRanges(ranges), fetcher.readRanges(ranges.map(r => ({ ...r, url: 'https://source.test/another-frame' })))]);
    assert.equal(calls, 2);
});

test('all consumers cancelling while queued prevents a network request and allows retry', async () => {
    const release = deferred();
    let cancelled = false, calls = 0;
    const fetcher = new ModelFetcher({ cache: cache(), concurrency: 1, fetch: async () => {
        calls++; return new Response(new Uint8Array(8), { status: 206 });
    } });
    const busy = fetcher.slot(() => release.promise);
    const check = () => { if (cancelled) throw new ModelCancelled(); };
    const results = Promise.allSettled([fetcher.readRanges(ranges, check), fetcher.readRanges(ranges, check)]);
    cancelled = true;
    release.resolve();
    await busy;
    assert.ok((await results).every(result => result.status === 'rejected' && result.reason instanceof ModelCancelled));
    assert.equal(calls, 0);
    cancelled = false;
    assert.equal((await fetcher.readRanges(ranges, check)).fetched, 8);
    assert.equal(calls, 1);
});

test('late consumers receive current shared progress instead of restarting at zero', async () => {
    const started = deferred(), finish = deferred();
    const memory = cache();
    memory.put('https://source.test/frame@0-3', new Uint8Array(4)); // the first range is already stored
    const fetcher = new ModelFetcher({ cache: memory, fetch: async () => {
        started.resolve(); await finish.promise;
        return new Response(new Uint8Array(4), { status: 206 });
    } });
    const owner = fetcher.readRanges(ranges);
    await started.promise;
    const progress = [];
    const other = fetcher.readRanges(ranges, undefined, (done, total) => progress.push([done, total]));
    assert.deepEqual(progress, [[1, 2]]);
    finish.resolve();
    await Promise.all([owner, other]);
    assert.deepEqual(progress, [[1, 2], [2, 2]]);
});

test('fetch places go to the most urgent waiter, then to the earliest', async () => {
    const fetcher = new ModelFetcher({ cache: cache(), concurrency: 1 });
    const release = deferred(), order = [];
    const busy = fetcher.slot(() => release.promise);
    const waiting = [['a', 2], ['b', 2.01], ['c', 0], ['d', 2]].map(([name, priority]) => fetcher.slot(async () => { order.push(name); }, priority));
    release.resolve();
    await busy;
    await Promise.all(waiting);
    assert.deepEqual(order, ['c', 'a', 'd', 'b']);
});

test('a read asks for its fetch place at the priority of its most urgent consumer', async () => {
    const calls = [], release = deferred();
    const fetcher = new ModelFetcher({ cache: cache(), concurrency: 1, fetch: async (url) => { calls.push(url); return new Response(new Uint8Array(4), { status: 206 }); } });
    const busy = fetcher.slot(() => release.promise);
    const at = (name) => [{ url: `https://source.test/${name}`, start: 0, end: 3 }];
    const reads = [fetcher.readRanges(at('late'), undefined, undefined, undefined, 2), fetcher.readRanges(at('shared'), undefined, undefined, undefined, 2),
        fetcher.readRanges(at('middle'), undefined, undefined, undefined, 1), fetcher.readRanges(at('shared'), undefined, undefined, undefined, 0)];
    await new Promise((r) => setTimeout(r, 10));
    release.resolve();
    await busy;
    await Promise.all(reads);
    assert.deepEqual(calls, ['https://source.test/shared', 'https://source.test/middle', 'https://source.test/late']);
});

/** A cache double that records puts and serves nothing. */
function recordingCache() {
    const puts = [];
    return { puts, get: async () => null, put: async (key, bytes) => { puts.push({ key, bytes: bytes.byteLength }); } };
}
const checkOf = (c) => () => { if (c.signal.aborted) throw new ModelCancelled(); };
async function until(fn, ms = 2000) {
    const t0 = Date.now();
    while (!fn()) {
        if (Date.now() - t0 > ms) throw new Error('condition not met in time');
        await new Promise((r) => setTimeout(r, 2));
    }
}

test('a shared read continues for its other consumer when one consumer aborts', async () => {
    const gate = deferred(), signals = [];
    const fetch = async (_u, init = {}) => { signals.push(init.signal ?? null); await gate.promise; return new Response(new Uint8Array(8), { status: 206 }); };
    const memory = recordingCache();
    const fetcher = new ModelFetcher({ cache: memory, fetch, concurrency: 4 });
    const a = new AbortController(), b = new AbortController();
    const one = [{ url: 'https://source.test/frame', start: 0, end: 7 }];
    const pa = fetcher.readRanges(one, checkOf(a), undefined, a.signal);
    const pb = fetcher.readRanges(one, checkOf(b), undefined, b.signal);
    await until(() => signals.length > 0);
    a.abort();
    assert.equal(signals[0].aborted, false, "one consumer's abort does not end a read another consumer still wants");
    gate.resolve();
    const result = await pb;
    assert.equal(result.bytes[0].length, 8, 'the surviving consumer receives the bytes');
    await assert.rejects(pa, ModelCancelled);
    assert.deepEqual(memory.puts.map((p) => p.bytes), [8], 'the surviving read is still cached');
});

test('aborting every consumer aborts the shared fetch and the read rejects as cancelled', async () => {
    const gate = deferred(), signals = [];
    const fetch = async (_u, init = {}) => {
        signals.push(init.signal ?? null);
        const aborted = new Promise((_, reject) => init.signal?.addEventListener('abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true }));
        await Promise.race([gate.promise, aborted]);
        return new Response(new Uint8Array(8), { status: 206 });
    };
    const memory = recordingCache();
    const fetcher = new ModelFetcher({ cache: memory, fetch, concurrency: 4 });
    const a = new AbortController(), b = new AbortController();
    const one = [{ url: 'https://source.test/frame', start: 0, end: 7 }];
    const pa = fetcher.readRanges(one, checkOf(a), undefined, a.signal);
    const pb = fetcher.readRanges(one, checkOf(b), undefined, b.signal);
    await until(() => signals.length > 0);
    a.abort();
    b.abort();
    assert.equal(signals[0].aborted, true, 'the shared fetch signal aborts');
    await assert.rejects(pa, ModelCancelled);
    await assert.rejects(pb, ModelCancelled);
    assert.deepEqual(memory.puts, [], 'an aborted read is never written to the cache');
    gate.resolve();
});

test('a read requested after every earlier consumer aborted starts a fresh fetch instead of joining the dead one', async () => {
    const gate = deferred();
    const fetch = async (_u, init = {}) => {
        if (init.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
        return new Response(new Uint8Array(4), { status: 206 });
    };
    const fetcher = new ModelFetcher({ cache: recordingCache(), fetch, concurrency: 1 });
    const busy = fetcher.slot(() => gate.promise);
    const one = [{ url: 'https://source.test/frame', start: 0, end: 3 }];
    const a = new AbortController(), b = new AbortController();
    const pa = fetcher.readRanges(one, checkOf(a), undefined, a.signal);
    pa.catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    a.abort();
    await new Promise((r) => setTimeout(r, 5));
    const pb = fetcher.readRanges(one, checkOf(b), undefined, b.signal);
    gate.resolve();
    await busy;
    assert.equal((await pb).bytes[0].length, 4, 'the live consumer gets bytes');
    await assert.rejects(pa, ModelCancelled);
});
