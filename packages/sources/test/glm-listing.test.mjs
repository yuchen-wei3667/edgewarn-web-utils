import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateDataSources } from '@edgewarn/web-utils/net';
import {
    GLM_SOURCE,
    glmHourPrefix,
    glmSatelliteFor,
    glmTimeListing,
    glmUrl,
    listGlm,
    parseGlmKey,
} from '@edgewarn/web-utils/goes/feed';

// The first four GOES-18 GLM files of 28 Apr 2024 03Z (day 119), as the bucket listed them.
const LIST = readFileSync(new URL('./fixtures/glm/list-g18-2024-119-03.xml', import.meta.url), 'utf8');
const EMPTY = '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>';

function bucket(pages) {
    const calls = [];
    const fetcher = async (url) => {
        const u = new URL(url, 'https://proxy.invalid');
        calls.push(`${u.origin === 'https://proxy.invalid' ? '' : u.origin}${u.pathname.replace(/\/$/, '')}|${u.searchParams.get('prefix')}`);
        return new Response(pages[calls.at(-1)] ?? EMPTY);
    };
    return { fetcher, calls };
}

test('parses a GLM key to its satellite and 20-second window', () => {
    const key = 'GLM-L2-LCFA/2024/119/03/OR_GLM-L2-LCFA_G18_s20241190300200_e20241190300400_c20241190300415.nc';
    assert.deepEqual(parseGlmKey(key, 9, 'https://noaa-goes18.s3.amazonaws.com'), {
        key,
        size: 9,
        satellite: 'G18',
        baseUrl: 'https://noaa-goes18.s3.amazonaws.com',
        startMs: Date.UTC(2024, 3, 28, 3, 0, 20),
        endMs: Date.UTC(2024, 3, 28, 3, 0, 40),
    });
    // The tenth-of-a-second digit counts.
    assert.equal(
        parseGlmKey('GLM-L2-LCFA/2024/015/10/OR_GLM-L2-LCFA_G18_s20240151004405_e20240151005005_c20240151005020.nc').startMs,
        Date.UTC(2024, 0, 15, 10, 4, 40, 500),
    );
    assert.equal(parseGlmKey(key.replace('/03/', '/04/')), null);
    assert.equal(parseGlmKey(key.replace('.nc', '.nc.gz')), null);
    assert.equal(parseGlmKey('ABI-L2-CMIPC/2024/119/03/OR_ABI-L2-CMIPC-M6C13_G18_s20241190301173_e2024119_c2024119.nc'), null);
});

test('builds day-of-year hour prefixes and file URLs', () => {
    assert.equal(glmHourPrefix(new Date(Date.UTC(2024, 3, 28, 3, 59))), 'GLM-L2-LCFA/2024/119/03/');
    assert.equal(glmHourPrefix(new Date(Date.UTC(2024, 11, 31, 23))), 'GLM-L2-LCFA/2024/366/23/');
    assert.equal(glmUrl({ key: 'GLM-L2-LCFA/x.nc', baseUrl: 'https://noaa-goes18.s3.amazonaws.com' }), 'https://noaa-goes18.s3.amazonaws.com/GLM-L2-LCFA/x.nc');
});

test('picks the satellite whose GLM covers a slot on a day', () => {
    const tag = (slot, iso) => glmSatelliteFor(slot, Date.parse(iso))?.tag ?? null;
    // GOES-16 was East from 18 Dec 2017, but its GLM files start on 13 Feb 2018.
    assert.equal(tag('east', '2018-01-10T00:00Z'), null);
    assert.equal(tag('east', '2018-02-13T16:00Z'), 'G16');
    // GOES-17's GLM came before it was West; it is the only West satellite with GLM then.
    assert.equal(tag('west', '2018-09-01T00:00Z'), 'G17');
    assert.equal(tag('west', '2024-04-28T03:00Z'), 'G18');
    // GOES-19 took East on 7 Apr 2025.
    assert.equal(tag('east', '2025-04-06T12:00Z'), 'G16');
    assert.equal(tag('east', '2025-04-08T12:00Z'), 'G19');
});

test('lists the files overlapping a range from the slot satellite, with a proxy bucket', async () => {
    const { fetcher, calls } = bucket({ '/api/goes18|GLM-L2-LCFA/2024/119/03/': LIST });
    const frames = await listGlm('west', new Date(Date.UTC(2024, 3, 28, 3, 0, 30)), new Date(Date.UTC(2024, 3, 28, 3, 0, 50)), {
        fetcher,
        baseUrl: '/api/goes{n}',
    });
    assert.deepEqual(calls, ['/api/goes18|GLM-L2-LCFA/2024/119/03/']);
    assert.deepEqual(
        frames.map((f) => new Date(f.startMs).toISOString().slice(11, 19)),
        ['03:00:20', '03:00:40'],
    );
    assert.equal(frames[0].baseUrl, '/api/goes18');
    await assert.rejects(listGlm('west', new Date(0), new Date(7 * 3_600_000), { fetcher }), /more than 6 hours/);
});

test('lists hour by hour and as a time listing, and lists nothing before any GLM', async () => {
    const { fetcher, calls } = bucket({ 'https://noaa-goes18.s3.amazonaws.com|GLM-L2-LCFA/2024/119/03/': LIST });
    const listing = glmTimeListing('west', { fetcher });
    const frames = await listing.list({ startMs: Date.UTC(2024, 3, 28, 2, 30), endMs: Date.UTC(2024, 3, 28, 3, 59) });
    assert.equal(calls.length, 2);
    assert.equal(frames.length, 4);
    assert.equal(frames[0].id, `G18:${Date.UTC(2024, 3, 28, 3)}`);
    const none = bucket({});
    assert.deepEqual(await listGlm('east', new Date(Date.UTC(2018, 0, 1)), new Date(Date.UTC(2018, 0, 1, 2)), { fetcher: none.fetcher }), []);
    assert.equal(none.calls.length, 0);
});

test('GLM is a valid registry entry', () => {
    assert.deepEqual(validateDataSources([GLM_SOURCE], Date.UTC(2026, 11, 2)), []);
    assert.equal(GLM_SOURCE.archiveStart, '2018-02-13');
});
