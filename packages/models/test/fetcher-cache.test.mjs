import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelFetcher } from '../dist/sources/fetcher.js';

/** A Map-backed byte cache whose reads can be held open, to see whether lookups overlap. */
function mapCache() {
    const store = new Map();
    let open = 0;
    const cache = {
        store,
        maxOpen: 0,
        async get(key) {
            open++;
            cache.maxOpen = Math.max(cache.maxOpen, open);
            await new Promise((r) => setTimeout(r, 2));
            open--;
            return store.get(key) ?? null;
        },
        put(key, bytes) { store.set(key, bytes); },
    };
    return cache;
}

test('an inventory read once is served from the byte cache by a fresh fetcher (a reloaded worker)', async () => {
    const cache = mapCache();
    const calls = [];
    const fetch = async (url) => { calls.push(url); return new Response('1:0:d=2026121612:TMP:2 m above ground:anl:\n'); };
    const first = new ModelFetcher({ cache, fetch });
    const text = await first.text('https://source.test/f.idx');
    await new Promise((r) => setTimeout(r, 0));
    const reloaded = new ModelFetcher({ cache, fetch });
    assert.equal(await reloaded.text('https://source.test/f.idx'), text);
    assert.deepEqual(calls, ['https://source.test/f.idx']);
    assert.equal(reloaded.stats.requests, 0);
});

test('a failed inventory read is neither cached nor remembered', async () => {
    const cache = mapCache();
    let status = 404;
    const fetcher = new ModelFetcher({ cache, fetch: async () => new Response('x', { status }) });
    await assert.rejects(fetcher.text('https://source.test/f.idx'));
    assert.equal(cache.store.size, 0);
    status = 200;
    assert.equal(await fetcher.text('https://source.test/f.idx'), 'x');
});

test('the in-memory inventory cache stays under its character budget, least recently used out first', async () => {
    const cache = { get: async () => null, put() {} };
    const calls = [];
    const fetcher = new ModelFetcher({ cache, textBytes: 25, fetch: async (url) => { calls.push(url); return new Response('x'.repeat(10)); } });
    for (const name of ['a', 'b', 'c']) await fetcher.text(`https://source.test/${name}.idx`);
    await new Promise((r) => setTimeout(r, 0));
    await fetcher.text('https://source.test/c.idx'); // still held
    await fetcher.text('https://source.test/a.idx'); // dropped for c, read again
    assert.deepEqual(calls.map((u) => u.slice(-5)), ['a.idx', 'b.idx', 'c.idx', 'a.idx']);
});

test('cache lookups for every range of a read overlap instead of running one after another', async () => {
    const cache = mapCache();
    const ranges = [0, 1, 2, 3].map((k) => ({ url: 'https://source.test/frame', start: k * 100, end: k * 100 + 9 }));
    for (const r of ranges) cache.store.set(`${r.url}@${r.start}-${r.end}`, new Uint8Array(10));
    const fetcher = new ModelFetcher({ cache, fetch: async () => { throw new Error('network used'); } });
    const { bytes, fetched } = await fetcher.readRanges(ranges);
    assert.equal(bytes.length, 4);
    assert.equal(fetched, 0);
    assert.equal(cache.maxOpen, 4);
});

test('range reads skip the HTTP cache, and a single range answered exactly is used without a copy', async () => {
    const inits = [];
    const body = Uint8Array.from([1, 2, 3, 4]);
    const fetcher = new ModelFetcher({ cache: { get: async () => null, put() {} }, fetch: async (_url, init) => { inits.push(init); return new Response(body, { status: 206 }); } });
    const { bytes } = await fetcher.readRanges([{ url: 'https://source.test/frame', start: 10, end: 13 }]);
    assert.equal(inits[0].cache, 'no-store');
    assert.deepEqual([...bytes[0]], [1, 2, 3, 4]);
});

test('a single range answered with more than it asked for is cut to its own bytes', async () => {
    const fetcher = new ModelFetcher({ cache: { get: async () => null, put() {} }, fetch: async () => new Response(Uint8Array.from([1, 2, 3, 4, 5, 6]), { status: 200 }) });
    const { bytes } = await fetcher.readRanges([{ url: 'https://source.test/frame', start: 0, end: 3 }]);
    assert.deepEqual([...bytes[0]], [1, 2, 3, 4]);
});
