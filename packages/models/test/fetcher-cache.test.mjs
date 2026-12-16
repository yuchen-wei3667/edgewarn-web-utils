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
