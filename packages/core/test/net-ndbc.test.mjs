import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import {
    OBS_SOURCES,
    fetchNdbcRange,
    fetchNdbcRealtime,
    fetchNdbcStations,
    fetchNdbcYear,
    ndbcHistoricalUrl,
    ndbcLatestUrl,
    ndbcRealtimeUrl,
    ndbcStationsUrl,
    parseNdbcLatest,
    parseNdbcStations,
    parseNdbcStdmet,
} from '@edgewarn/web-utils/net';

// Short files in NDBC's layouts: a realtime file (names and units header), the latest-observations
// table, a 1998 archive file (unmarked header, two-digit years, `BAR`) and the station list.
const fixture = (name) => readFileSync(new URL(`./fixtures/ndbc/${name}`, import.meta.url), 'utf8');

test('builds the station, latest, realtime and archive URLs', () => {
    assert.equal(ndbcStationsUrl(), 'https://www.ndbc.noaa.gov/activestations.xml');
    assert.equal(ndbcLatestUrl('/api/ndbc'), '/api/ndbc/data/latest_obs/latest_obs.txt');
    assert.equal(ndbcRealtimeUrl('buzm3'), 'https://www.ndbc.noaa.gov/data/realtime2/BUZM3.txt');
    assert.equal(
        ndbcHistoricalUrl('BUZM3', 2023),
        'https://www.ndbc.noaa.gov/data/historical/stdmet/buzm3h2023.txt.gz',
    );
    assert.throws(() => ndbcRealtimeUrl('../x'), /NDBC station id/);
    assert.throws(() => ndbcHistoricalUrl('41009', 1.5), /archive year/);
});

test('reads the station list with flags and entities', () => {
    const s = parseNdbcStations(fixture('activestations.xml'));
    assert.deepEqual(s.map((x) => x.id), ['41009', '0Y2W3', '21413']);
    assert.deepEqual(s[0], {
        id: '41009',
        name: 'CANAVERAL 20 NM East of Cape Canaveral, FL',
        lat: 28.508,
        lon: -80.185,
        elevationM: 0,
        owner: 'NDBC',
        program: 'NDBC Meteorological/Ocean',
        type: 'buoy',
        met: true,
        currents: false,
        waterQuality: false,
        dart: false,
    });
    assert.equal(s[2].name, 'SOUTHEAST TOKYO & 700NM');
    assert.equal(s[2].elevationM, null);
    assert.equal(s[2].dart, true);
});

test('reads a realtime file in metric units, oldest first, with MM and nines as missing', () => {
    const obs = parseNdbcStdmet(fixture('41009.txt'), '41009');
    assert.deepEqual(obs.map((o) => new Date(o.timeMs).toISOString()), [
        '2026-12-01T14:40:00.000Z',
        '2026-12-01T14:50:00.000Z',
        '2026-12-01T15:00:00.000Z',
    ]);
    const newest = obs[2];
    assert.equal(newest.station, '41009');
    assert.equal(newest.windDirDeg, 340);
    assert.equal(newest.windSpeedKt, 13.6);
    assert.equal(newest.gustKt, 17.5);
    assert.equal(newest.waveHeightM, 1.2);
    assert.equal(newest.dominantPeriodS, 6);
    assert.equal(newest.waveDirDeg, 350);
    assert.equal(newest.pressureHpa, 1021.3);
    assert.equal(newest.pressureTendencyHpa, 0.5);
    assert.equal(newest.waterTempC, 24.5);
    assert.equal(newest.visibilityM, null);
    assert.equal(newest.lat, null);
    assert.equal(obs[1].windDirDeg, null, 'calm has no direction');
    const blank = obs[0];
    for (const key of ['windDirDeg', 'windSpeedKt', 'waveHeightM', 'pressureHpa', 'airTempC', 'dewpointC', 'visibilityM', 'tideM'])
        assert.equal(blank[key], null, key);
});

test('reads an old archive file with two-digit years and its old column names', () => {
    const obs = parseNdbcStdmet(fixture('42001h1998.txt'), '42001');
    assert.equal(obs.length, 2);
    assert.equal(obs[0].timeMs, Date.UTC(1998, 0, 1, 0));
    assert.equal(obs[0].windDirDeg, 120);
    assert.equal(obs[0].pressureHpa, 1016.4);
    assert.equal(obs[0].dewpointC, null);
    assert.equal(obs[1].pressureHpa, null);
});

test('reads every station of the latest-observations table with its position', () => {
    const obs = parseNdbcLatest(fixture('latest_obs.txt'));
    assert.deepEqual(obs.map((o) => o.station), ['13001', '41009', '8726520']);
    assert.equal(obs[0].lat, 12);
    assert.equal(obs[0].lon, -23);
    assert.equal(obs[1].pressureTendencyHpa, -0.4);
    assert.equal(obs[1].visibilityM, 1852);
    assert.equal(obs[2].tideM, 0.38);
    assert.equal(obs[2].timeMs, Date.UTC(2026, 11, 1, 15, 6));
});

const fetcher = (files, seen = []) => async (url) => {
    seen.push(String(url));
    const body = files[String(url)];
    return body === undefined ? new Response('nope', { status: 404 }) : new Response(body);
};

test('fetches, gunzips archive years and treats a missing file as no data', async () => {
    const files = {
        'https://www.ndbc.noaa.gov/activestations.xml': fixture('activestations.xml'),
        'https://www.ndbc.noaa.gov/data/realtime2/41009.TXT': 'x',
        'https://www.ndbc.noaa.gov/data/realtime2/41009.txt': fixture('41009.txt'),
        'https://www.ndbc.noaa.gov/data/historical/stdmet/42001h1998.txt.gz': gzipSync(fixture('42001h1998.txt')),
    };
    const config = { fetch: fetcher(files), userAgent: null };
    assert.equal((await fetchNdbcStations(config)).length, 3);
    assert.equal((await fetchNdbcRealtime('41009', config)).length, 3);
    assert.equal((await fetchNdbcYear('42001', 1998, config)).length, 2);
    assert.deepEqual(await fetchNdbcYear('42001', 1999, config), []);
    await assert.rejects(
        fetchNdbcRealtime('41009', { fetch: async () => new Response('', { status: 500 }), userAgent: null }),
        /HTTP 500/,
    );
});

test('a range reads past years from the archive and recent days from the realtime file', async () => {
    const seen = [];
    const files = {
        'https://www.ndbc.noaa.gov/data/realtime2/41009.txt': fixture('41009.txt'),
        'https://www.ndbc.noaa.gov/data/historical/stdmet/41009h2025.txt.gz': gzipSync(
            '#YY  MM DD hh mm WDIR WSPD\n#yr  mo dy hr mn degT m/s\n2025 12 31 23 50 180 5.0\n',
        ),
    };
    const config = { fetch: fetcher(files, seen), userAgent: null, now: () => Date.UTC(2026, 11, 1, 16) };
    const recent = await fetchNdbcRange('41009', { startMs: Date.UTC(2026, 11, 1, 14, 45), endMs: Date.UTC(2026, 11, 1, 16) }, config);
    assert.equal(recent.length, 2);
    assert.deepEqual(seen, ['https://www.ndbc.noaa.gov/data/realtime2/41009.txt']);
    seen.length = 0;
    const span = await fetchNdbcRange('41009', { startMs: Date.UTC(2025, 11, 31), endMs: Date.UTC(2026, 11, 1, 16) }, config);
    assert.deepEqual(span.map((o) => new Date(o.timeMs).toISOString().slice(0, 16)), [
        '2025-12-31T23:50',
        '2026-12-01T14:40',
        '2026-12-01T14:50',
        '2026-12-01T15:00',
    ]);
    assert.equal(seen.length, 2);
    await assert.rejects(fetchNdbcRange('41009', { startMs: Date.UTC(2020, 0, 1), endMs: Date.UTC(2026, 0, 1) }, config), /more than 3 years/);
});

test('the registry lists NDBC as an observation source read through a proxy', () => {
    const e = OBS_SOURCES.find((s) => s.id === 'ndbc');
    assert.equal(e.origin, 'https://www.ndbc.noaa.gov');
    assert.equal(e.corsVerifiedOn, null);
});
