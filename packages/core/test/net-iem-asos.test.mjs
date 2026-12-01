import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    fetchIemAsos,
    fetchIemNetwork,
    iemAsosUrl,
    iemNetworkUrl,
    parseIemAsosCsv,
    parseIemNetwork,
} from '@edgewarn/web-utils/net';

// Hand-built in the column layout asos.py answers with (data=all, latlon=yes); IEM could not be reached
// from the test environment, so the rows were written from the matching ISD reports.
const csv = readFileSync(new URL('./fixtures/obs/iem-asos-okc.csv', import.meta.url), 'utf8');
const network = JSON.parse(
    readFileSync(new URL('./fixtures/obs/iem-network-ok-asos.geojson', import.meta.url), 'utf8'),
);
const at = (obs, iso) => obs.find((o) => o.timeMs === Date.parse(iso));

test('builds a UTC request for one station and range', () => {
    const url = new URL(
        iemAsosUrl('OKC', {
            startMs: Date.parse('2024-04-28T00:00:00Z'),
            endMs: Date.parse('2024-04-28T03:00:00Z'),
        }),
    );
    assert.equal(url.origin + url.pathname, 'https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py');
    const q = Object.fromEntries(url.searchParams);
    assert.equal(q.station, 'OKC');
    assert.equal(q.data, 'all');
    assert.equal(q.tz, 'Etc/UTC');
    assert.equal(q.format, 'comma');
    assert.equal(q.latlon, 'yes');
    assert.deepEqual([q.year1, q.month1, q.day1, q.hour1, q.minute1], ['2024', '04', '28', '00', '00']);
    assert.deepEqual([q.year2, q.month2, q.day2, q.hour2, q.minute2], ['2024', '04', '28', '03', '01']);
    assert.match(
        iemAsosUrl('KOKC', { startMs: 0, endMs: 0 }, 'https://proxy.example/iem'),
        /^https:\/\/proxy\.example\/iem\/cgi-bin/,
    );
    assert.throws(() => iemAsosUrl('okc;', { startMs: 0, endMs: 0 }), /Not an ASOS station id/);
    assert.throws(() => iemAsosUrl('OKC', { startMs: 0, endMs: 40 * 86_400_000 }), /more than 31 days/);
});

test('converts each report to metric units', () => {
    const obs = parseIemAsosCsv(csv);
    assert.equal(obs.length, 4);
    const ob = at(obs, '2024-04-28T00:52:00Z');
    assert.equal(ob.station, 'OKC');
    assert.equal(ob.reportType, 'METAR');
    assert.equal(ob.lat, 35.3889);
    assert.equal(ob.lon, -97.6007);
    assert.equal(ob.elevationM, 393);
    assert.equal(ob.tempC, 22.8);
    assert.equal(ob.dewpointC, 18.3);
    assert.equal(ob.windDirDeg, 150);
    assert.equal(ob.windSpeedKt, 19);
    assert.equal(ob.gustKt, 27);
    assert.equal(ob.visibilityM, 16093);
    assert.equal(ob.altimeterHpa, 1005.1);
    assert.equal(ob.mslpHpa, 1003.7);
    assert.deepEqual(ob.clouds, [
        { cover: 'SCT', baseM: 2591 },
        { cover: 'OVC', baseM: 3658 },
    ]);
    assert.equal(ob.ceilingM, 3658);
    assert.equal(ob.skyCover, 'OVC');
    assert.equal(ob.precip1hMm, 0);
    assert.equal(ob.weather, null);
    assert.match(ob.metar, /^KOKC 280052Z 15019G27KT/);
});

test('reads specials, calm wind, traces, quoted text and vertical visibility', () => {
    const obs = parseIemAsosCsv(csv);
    const speci = at(obs, '2024-04-28T02:33:00Z');
    assert.equal(speci.reportType, 'SPECI');
    assert.equal(speci.weather, '+TSRA BR');
    assert.equal(speci.precip1hMm, 5.1);
    assert.equal(speci.visibilityM, 1609);
    assert.equal(speci.ceilingM, 457);
    assert.equal(speci.mslpHpa, null);

    const calm = at(obs, '2024-04-28T02:44:00Z');
    assert.equal(calm.windSpeedKt, 0);
    assert.equal(calm.windDirDeg, null);
    assert.equal(calm.gustKt, null);
    assert.equal(calm.precip1hMm, 0);
    assert.deepEqual(calm.clouds, [{ cover: 'CLR', baseM: null }]);
    assert.equal(calm.skyCover, 'CLR');
    assert.equal(calm.ceilingM, null);
    assert.match(calm.metar, /RMK AO2, PRESFR$/);

    const fog = at(obs, '2024-04-28T02:52:00Z');
    assert.equal(fog.tempC, null);
    assert.equal(fog.windSpeedKt, null);
    assert.equal(fog.windDirDeg, null);
    assert.equal(fog.precip1hMm, null);
    assert.equal(fog.visibilityM, 402);
    assert.equal(fog.skyCover, 'VV');
    assert.equal(fog.ceilingM, 61);
});

test('fetches through the injected fetch, keeps the range and reports errors', async () => {
    const urls = [];
    const fetch = async (url) => {
        urls.push(String(url));
        return new Response(csv, { status: 200 });
    };
    const range = { startMs: Date.parse('2024-04-28T02:30:00Z'), endMs: Date.parse('2024-04-28T02:45:00Z') };
    const obs = await fetchIemAsos('OKC', range, { fetch, baseUrl: 'https://proxy.example/iem' });
    assert.deepEqual(
        obs.map((o) => new Date(o.timeMs).toISOString()),
        ['2024-04-28T02:33:00.000Z', '2024-04-28T02:44:00.000Z'],
    );
    assert.match(urls[0], /^https:\/\/proxy\.example\/iem\/cgi-bin\/request\/asos\.py\?station=OKC&/);
    await assert.rejects(
        fetchIemAsos('OKC', range, { fetch: async () => new Response('ERROR: Malformed station\n') }),
        /Malformed station/,
    );
    await assert.rejects(
        fetchIemAsos('OKC', range, { fetch: async () => new Response('', { status: 503 }) }),
        /HTTP 503/,
    );
});

test('lists the stations of a network', async () => {
    assert.equal(
        iemNetworkUrl('OK_ASOS'),
        'https://mesonet.agron.iastate.edu/geojson/network/OK_ASOS.geojson',
    );
    assert.throws(() => iemNetworkUrl('../x'), /Not an IEM network id/);
    const stations = parseIemNetwork(network);
    assert.deepEqual(
        stations.map((s) => s.id),
        ['OKC', 'CQB'],
    );
    assert.deepEqual(stations[0], {
        id: 'OKC',
        name: 'Oklahoma City/Will Rogers',
        network: 'OK_ASOS',
        lat: 35.3889,
        lon: -97.6007,
        elevationM: 393,
        state: 'OK',
        wfo: 'OUN',
        tzname: 'America/Chicago',
        archiveBegin: '1937-01-01',
        archiveEnd: null,
        online: true,
    });
    assert.equal(stations[1].archiveEnd, '2019-06-30');
    assert.equal(stations[1].online, false);
    assert.deepEqual(parseIemNetwork(null), []);
    const got = await fetchIemNetwork('OK_ASOS', { fetch: async () => Response.json(network) });
    assert.equal(got.length, 2);
});
