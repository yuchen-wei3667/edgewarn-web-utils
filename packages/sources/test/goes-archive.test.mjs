import test from 'node:test';
import assert from 'node:assert/strict';
import { getGoesBand, getGoesSector } from '@edgewarn/web-utils/goes';
import {
    fileStem,
    GOES_ANY_SCAN_MODE,
    GOES_SATELLITES,
    goesArchiveOptions,
    goesArchiveUrl,
    listGoesArchive,
    goesArchiveTimeListing,
} from '@edgewarn/web-utils/goes/feed';

const C13 = getGoesBand('GOES_ABI_C13_BrightnessTemp');
const CONUS = getGoesSector('C');

/** Buckets by host, each answering ListObjectsV2 by prefix; records host and prefix of every call. */
function buckets(byHost) {
    const calls = [];
    const fetcher = async (url) => {
        const u = new URL(url);
        const prefix = u.searchParams.get('prefix') ?? '';
        calls.push(`${u.host.split('.')[0]} ${prefix}`);
        const keys = (byHost[u.host.split('.')[0]] ?? []).filter((k) => k.startsWith(prefix));
        const body = keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('');
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${body}</ListBucketResult>`);
    };
    return { fetcher, calls };
}

const key = (sat, mode, ch, yyyy, doy, hh, mm) =>
    `ABI-L2-CMIPC/${yyyy}/${doy}/${hh}/OR_ABI-L2-CMIPC-M${mode}C${ch}_${sat}_s${yyyy}${doy}${hh}${mm}204_e${yyyy}${doy}${hh}${mm}577_c${yyyy}${doy}${hh}${mm}599.nc`;

test('any scan mode lists the whole product hour', () => {
    assert.equal(fileStem('CMIPC', 'C13', GOES_ANY_SCAN_MODE, 'G16'), 'OR_ABI-L2-CMIPC-M');
    const g16 = GOES_SATELLITES.find((s) => s.tag === 'G16');
    assert.deepEqual(goesArchiveOptions(g16, { frames: 3 }), {
        frames: 3,
        baseUrl: 'https://noaa-goes16.s3.amazonaws.com',
        satellite: 'G16',
        scanMode: GOES_ANY_SCAN_MODE,
    });
});

test('a 2018 East listing reads GOES-16 in scan mode 3 and keeps only the band asked for', async () => {
    const { fetcher, calls } = buckets({
        'noaa-goes16': [
            key('G16', 3, '13', 2018, 119, '03', '02'),
            key('G16', 3, '13', 2018, 119, '03', '07'),
            key('G16', 3, '01', 2018, 119, '03', '02'),
        ],
    });
    const frames = await listGoesArchive(CONUS, C13, 'east', new Date(Date.UTC(2018, 3, 29, 3)), new Date(Date.UTC(2018, 3, 29, 3, 59)), { fetcher });
    assert.deepEqual(frames.map((f) => [f.satellite, f.timestamp]), [
        ['G16', '20180429-030220'],
        ['G16', '20180429-030720'],
    ]);
    assert.deepEqual(calls, ['noaa-goes16 ABI-L2-CMIPC/2018/119/03/OR_ABI-L2-CMIPC-M']);
    assert.equal(goesArchiveUrl(frames[0]), `https://noaa-goes16.s3.amazonaws.com/${frames[0].band.key}`);
});

test('a West listing across the January 2023 handover switches from GOES-17 to GOES-18', async () => {
    const { fetcher } = buckets({
        'noaa-goes17': [key('G17', 6, '13', 2023, '003', '23', '56')],
        'noaa-goes18': [key('G18', 6, '13', 2023, '004', '00', '01'), key('G18', 6, '13', 2023, '003', '23', '56')],
    });
    const listing = goesArchiveTimeListing(CONUS, C13, 'west', { fetcher });
    assert.equal(listing.source, 'goes-west:C:GOES_ABI_C13_BrightnessTemp');
    const frames = await listing.list({ startMs: Date.UTC(2023, 0, 3, 23, 50), endMs: Date.UTC(2023, 0, 4, 0, 10) });
    assert.deepEqual(frames.map((f) => f.id), ['G17:20230103-235620', 'G18:20230104-000120']);
    await assert.rejects(listing.list({ startMs: 0, endMs: 49 * 3_600_000 }), /more than 48 hours/);
});

test('days before a slot had a satellite list nothing', async () => {
    const { fetcher, calls } = buckets({});
    assert.deepEqual(await listGoesArchive(CONUS, C13, 'west', new Date(Date.UTC(2017, 5, 1)), new Date(Date.UTC(2017, 5, 1, 1)), { fetcher }), []);
    assert.deepEqual(calls, []);
});
