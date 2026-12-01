import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateDataSources } from '@edgewarn/web-utils/net';
import {
    GMGSI_CHANNELS,
    GMGSI_SOURCE,
    gmgsiDayPrefix,
    gmgsiTimeListing,
    gmgsiUrl,
    listGmgsiDay,
    parseGmgsiKey,
} from '@edgewarn/web-utils/goes/feed';

const fixture = (name) => readFileSync(new URL(`./fixtures/gmgsi/${name}`, import.meta.url), 'utf8');

/** Answers a listing with the fixture whose prefix it asks for, or an empty page. */
function bucket(byPrefix) {
    const calls = [];
    const fetcher = async (url) => {
        const prefix = new URL(url).searchParams.get('prefix');
        calls.push(prefix);
        return new Response(byPrefix[prefix] ?? '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
    };
    return { fetcher, calls };
}

test('parses both naming styles and rejects keys that disagree with their folder', () => {
    const v3 = parseGmgsiKey('GMGSI_LW/2026/11/30/12/GLOBCOMPLIR_v3r0_blend_s202611301200000_e202611301209599_c202611301233443.nc', 7);
    assert.deepEqual(v3, { key: v3.key, size: 7, channel: 'LW', timeMs: Date.UTC(2026, 10, 30, 12), naming: 'v3' });
    const old = parseGmgsiKey('GMGSI_WV/2021/07/12/21/GLOBCOMPWV_nc.2021071221');
    assert.equal(old.naming, 'legacy');
    assert.equal(old.timeMs, Date.UTC(2021, 6, 12, 21));
    assert.equal(parseGmgsiKey('GMGSI_LW/2021/07/12/21/GLOBCOMPWV_nc.2021071221'), null);
    assert.equal(parseGmgsiKey('GMGSI_LW/2021/07/12/22/GLOBCOMPLIR_nc.2021071221'), null);
    assert.equal(parseGmgsiKey('GMGSI_LW/2021/07/12/21/GLOBCOMPLIR_nc.2021071221.gz'), null);
});

test('an hour with both styles lists once, with the current file', async () => {
    const { fetcher, calls } = bucket({ 'GMGSI_LW/2025/06/02/': fixture('list-lw-20250602.xml') });
    const frames = await listGmgsiDay('LW', new Date(Date.UTC(2025, 5, 2, 9)), { fetcher });
    assert.deepEqual(calls, ['GMGSI_LW/2025/06/02/']);
    assert.equal(frames.length, 24);
    assert.deepEqual(frames.map((f) => new Date(f.timeMs).getUTCHours()), [...Array(24).keys()]);
    assert.ok(frames.every((f) => f.naming === 'v3'));
    assert.ok(frames.every((f) => f.size > 1_000_000));
    assert.equal(gmgsiUrl(frames[0].key), `https://noaa-gmgsi-pds.s3.amazonaws.com/${frames[0].key}`);
});

test('a retired channel and days before the archive list nothing', async () => {
    const { fetcher, calls } = bucket({ 'GMGSI_SSR/2025/06/03/': fixture('list-ssr-20250603.xml') });
    const ssr = await listGmgsiDay('SSR', new Date(Date.UTC(2025, 5, 3)), { fetcher });
    assert.equal(ssr.length, 21);
    assert.ok(ssr.every((f) => f.naming === 'legacy'));
    assert.deepEqual(await listGmgsiDay('SSR', new Date(Date.UTC(2025, 5, 4)), { fetcher }), []);
    assert.deepEqual(await listGmgsiDay('LW', new Date(Date.UTC(2021, 6, 11)), { fetcher }), []);
    assert.deepEqual(calls, ['GMGSI_SSR/2025/06/03/']);
    await assert.rejects(listGmgsiDay('IR', new Date(), { fetcher }), /Unknown GMGSI channel/);
});

test('a time listing spans days and keeps the range', async () => {
    const { fetcher, calls } = bucket({ 'GMGSI_LW/2025/06/02/': fixture('list-lw-20250602.xml') });
    const listing = gmgsiTimeListing('LW', { fetcher });
    assert.equal(listing.source, 'gmgsi:LW');
    const frames = await listing.list({ startMs: Date.UTC(2025, 5, 1, 22), endMs: Date.UTC(2025, 5, 2, 2) });
    assert.deepEqual(calls, ['GMGSI_LW/2025/06/01/', 'GMGSI_LW/2025/06/02/']);
    assert.deepEqual(frames.map((f) => f.timeMs), [0, 1, 2].map((h) => Date.UTC(2025, 5, 2, h)));
    assert.equal(gmgsiDayPrefix('VIS', new Date(Date.UTC(2024, 0, 9, 23))), 'GMGSI_VIS/2024/01/09/');
});

test('registry entries are sound', () => {
    assert.deepEqual(validateDataSources([GMGSI_SOURCE], Date.UTC(2026, 11, 1)), []);
    assert.deepEqual(GMGSI_CHANNELS.map((c) => c.id), ['LW', 'SW', 'VIS', 'WV', 'SSR']);
});
