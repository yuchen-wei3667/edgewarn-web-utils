import test from 'node:test';
import assert from 'node:assert/strict';
import {
    TDWR_LEVEL3_PRODUCTS,
    VAD_WIND_PROFILE_PRODUCT,
    level3ProductTimeListing,
    listLevel3ProductDay,
    parseLevel3ProductKey,
} from '@edgewarn/web-utils/nexrad/feed';

const contents = (keys) => keys.map((k) => `<Contents><Key>${k}</Key><Size>10</Size></Contents>`).join('');
const xml = (keys) => `<?xml version="1.0"?><ListBucketResult>${contents(keys)}<IsTruncated>false</IsTruncated></ListBucketResult>`;

function bucket(byPrefix) {
    const calls = [];
    const fetcher = async (url) => {
        const u = new URL(url);
        calls.push(`${u.origin}|${u.searchParams.get('prefix')}`);
        return new Response(xml(byPrefix[u.searchParams.get('prefix')] ?? []));
    };
    return { fetcher, calls };
}

test('parses any Level III key, TDWR and wind profile included', () => {
    assert.deepEqual(parseLevel3ProductKey('OKC_TZ0_2024_04_28_03_00_59'), {
        site: 'OKC',
        product: 'TZ0',
        timeMs: Date.UTC(2024, 3, 28, 3, 0, 59),
    });
    assert.equal(parseLevel3ProductKey('TLX_NVW_2024_04_28_03_00_00').product, 'NVW');
    assert.equal(parseLevel3ProductKey('TLX_NVW_2024_02_30_03_00_00'), null);
    assert.equal(parseLevel3ProductKey('TLX_NVW_2024_04_28_03_00'), null);
    assert.deepEqual(TDWR_LEVEL3_PRODUCTS.longRange, ['TZL']);
    assert.equal(VAD_WIND_PROFILE_PRODUCT, 'NVW');
});

test('lists one product of a site on a day, leaving out other products and sites', async () => {
    const { fetcher, calls } = bucket({
        'OKC_TV0_2024_04_28_': [
            'OKC_TV0_2024_04_28_03_01_59',
            'OKC_TV0_2024_04_28_03_00_59',
            'OKC_TV1_2024_04_28_03_00_59',
            'OKC_TV0_2024_04_28_xx',
        ],
    });
    const files = await listLevel3ProductDay('TOKC', 'TV0', new Date(Date.UTC(2024, 3, 28, 12)), { fetcher });
    assert.deepEqual(calls, ['https://unidata-nexrad-level3.s3.amazonaws.com|OKC_TV0_2024_04_28_']);
    assert.deepEqual(
        files.map((f) => [f.key, f.site, f.product]),
        [
            ['OKC_TV0_2024_04_28_03_00_59', 'TOKC', 'TV0'],
            ['OKC_TV0_2024_04_28_03_01_59', 'TOKC', 'TV0'],
        ],
    );
    await assert.rejects(listLevel3ProductDay('OKC', 'TV0', new Date(), { fetcher }), /site id/);
    await assert.rejects(listLevel3ProductDay('TOKC', 'TV0/../x', new Date(), { fetcher }), /Level III product/);
});

test('lists a wind profile as a time listing across days', async () => {
    const { fetcher, calls } = bucket({
        'TLX_NVW_2024_04_27_': ['TLX_NVW_2024_04_27_23_56_00'],
        'TLX_NVW_2024_04_28_': ['TLX_NVW_2024_04_28_00_00_00', 'TLX_NVW_2024_04_28_03_00_00'],
    });
    const frames = await level3ProductTimeListing('KTLX', 'NVW', { fetcher, level3Url: 'https://proxy.example/l3' }).list({
        startMs: Date.UTC(2024, 3, 27, 23),
        endMs: Date.UTC(2024, 3, 28, 1),
    });
    assert.deepEqual(calls.map((c) => c.split('|')[0]), ['https://proxy.example', 'https://proxy.example']);
    assert.deepEqual(frames.map((f) => f.id), ['TLX_NVW_2024_04_27_23_56_00', 'TLX_NVW_2024_04_28_00_00_00']);
});
