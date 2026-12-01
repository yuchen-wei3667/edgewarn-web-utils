import test from 'node:test';
import assert from 'node:assert/strict';
import { nexradArchiveTimeListing, nexradLevel3TimeListing } from '@edgewarn/web-utils/nexrad/feed';
import { mrmsTimeListing } from '@edgewarn/web-utils/mrms';
import { goesTimeListing, GOES_MAX_LISTING_HOURS } from '@edgewarn/web-utils/goes/feed';
import { getGoesSector, getGoesBand } from '@edgewarn/web-utils/goes';
import { snapToFrame } from '@edgewarn/web-utils/time';

/** A bucket that answers a ListObjectsV2 request with every key under the asked prefix. */
function bucket(keys, calls = []) {
    return async (url) => {
        const u = new URL(url);
        calls.push(u.searchParams.get('prefix'));
        const prefix = u.searchParams.get('prefix') ?? '';
        const body = keys
            .filter((k) => k.startsWith(prefix))
            .map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`)
            .join('');
        return new Response(`<ListBucketResult>${body}<IsTruncated>false</IsTruncated></ListBucketResult>`);
    };
}

const at = (d, h, m, s = 0) => Date.UTC(2024, 3, d, h, m, s);

test('Level II volumes across midnight list as one range and snap with their offset', async () => {
    const calls = [];
    const fetcher = bucket([
        '2024/04/27/KTLX/KTLX20240427_235801_V06',
        '2024/04/27/KTLX/KTLX20240427_235801_V06_MDM',
        '2024/04/28/KTLX/KTLX20240428_000312_V06',
        '2024/04/28/KTLX/KTLX20240428_032110_V06',
    ], calls);
    const listing = nexradArchiveTimeListing('KTLX', { fetcher });
    assert.equal(listing.source, 'nexrad-l2:KTLX');
    const frames = await listing.list({ startMs: at(27, 23, 0), endMs: at(28, 1, 0) });
    assert.deepEqual(frames.map((f) => f.item.timestamp), ['20240427-235801', '20240428-000312']);
    assert.deepEqual(calls, ['2024/04/27/KTLX/', '2024/04/28/KTLX/']);
    const snap = snapToFrame(frames, at(28, 0, 2));
    assert.equal(snap.frame.id, '2024/04/28/KTLX/KTLX20240428_000312_V06');
    assert.equal(snap.offsetMs, 72_000);
});

test('Level III volumes list by their volume start', async () => {
    const fetcher = bucket(['TLX_N3B_2024_04_28_03_24_07', 'TLX_N3B_2024_04_28_03_19_55']);
    const frames = await nexradLevel3TimeListing('KTLX', { fetcher }).list({ startMs: at(28, 0, 0), endMs: at(28, 4, 0) });
    assert.deepEqual(frames.map((f) => f.id), ['20240428-031955', '20240428-032407']);
    assert.equal(frames[1].timeMs, at(28, 3, 24, 7));
});

test('an MRMS product lists its timestamps over a range', async () => {
    const p = 'MergedReflectivityQCComposite_00.50';
    const fetcher = bucket([
        `CONUS/${p}/20240428/MRMS_${p}_20240428-032038.grib2.gz`,
        `CONUS/${p}/20240428/MRMS_${p}_20240428-032238.grib2.gz`,
        `CONUS/${p}/20240428/MRMS_${p}_20240428-062038.grib2.gz`,
    ]);
    const frames = await mrmsTimeListing(p, { fetcher }).list({ startMs: at(28, 3, 0), endMs: at(28, 4, 0) });
    assert.deepEqual(frames.map((f) => f.item), ['20240428-032038', '20240428-032238']);
});

test('a GOES band lists its scans and refuses an oversized range', async () => {
    const sector = getGoesSector('M1');
    const band = getGoesBand('GOES_ABI_C13_BrightnessTemp');
    const fetcher = bucket([
        'ABI-L2-CMIPM/2024/119/03/OR_ABI-L2-CMIPM1-M6C13_G16_s20241190324254_e20241190324311_c20241190324377.nc',
        'ABI-L2-CMIPM/2024/119/03/OR_ABI-L2-CMIPM1-M6C13_G16_s20241190323254_e20241190323311_c20241190323377.nc',
    ]);
    const listing = goesTimeListing(sector, band, { fetcher, satellite: 'G16', baseUrl: 'https://noaa-goes16.s3.amazonaws.com' });
    assert.equal(listing.source, 'goes:G16:M1:GOES_ABI_C13_BrightnessTemp');
    const frames = await listing.list({ startMs: at(28, 3, 0), endMs: at(28, 3, 59) });
    assert.deepEqual(frames.map((f) => f.id), ['20240428-032325', '20240428-032425']);
    await assert.rejects(listing.list({ startMs: 0, endMs: (GOES_MAX_LISTING_HOURS + 1) * 3_600_000 }), /more than/);
    await assert.rejects(listing.list({ startMs: 1, endMs: 0 }), /ends before/);
});
