import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelFetcher } from '../dist/sources/fetcher.js';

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
