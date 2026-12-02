import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    OBS_SOURCES,
    archiveCovers,
    fetchGhcnhRange,
    fetchGhcnhStations,
    fetchGhcnhYear,
    ghcnhStationsUrl,
    ghcnhUrl,
    parseGhcnhPsv,
    parseGhcnhStations,
} from '@edgewarn/web-utils/net';

// Real rows: the header and the first five reports of 28 Apr 2024 from Oklahoma City's 2024 file
// (a SYNOP, two METARs and two SPECIs), and four rows of the station list.
const fixture = (name) => readFileSync(new URL(`./fixtures/ghcnh/${name}`, import.meta.url), 'utf8');
const PSV = fixture('GHCNh_USW00013967_2024.psv');

test('builds the station-year and station list URLs', () => {
    assert.equal(
        ghcnhUrl('USW00013967', 2024),
        'https://noaa-ghcnh-pds.s3.amazonaws.com/hourly/access/by-year/2024/psv/GHCNh_USW00013967_2024.psv',
    );
    assert.equal(ghcnhUrl('ACU55-00189', 1990, '/api/ghcnh'), '/api/ghcnh/hourly/access/by-year/1990/psv/GHCNh_ACU55-00189_1990.psv');
    assert.equal(ghcnhStationsUrl(), 'https://noaa-ghcnh-pds.s3.amazonaws.com/hourly/doc/ghcnh-station-list.csv');
    assert.throws(() => ghcnhUrl('KOKC', 2024), /GHCN station id/);
    assert.throws(() => ghcnhUrl('../x/../../y', 2024), /GHCN station id/);
    assert.throws(() => ghcnhUrl('USW00013967', 2024.5), /year/);
});

test('reads a METAR row in metric units turned into knots and metres', () => {
    const obs = parseGhcnhPsv(PSV);
    assert.equal(obs.length, 5);
    const metar = obs[1];
    assert.equal(metar.station, 'USW00013967');
    assert.equal(metar.timeMs, Date.UTC(2024, 3, 28, 0, 52));
    assert.equal(metar.reportType, 'METAR');
    assert.deepEqual([metar.lat, metar.lon, metar.elevationM], [35.3883, -97.6003, 389.8]);
    assert.deepEqual([metar.tempC, metar.dewpointC], [22.8, 18.9]);
    // 9.8 m/s and 13.9 m/s are the report's 19 and 27 knots.
    assert.deepEqual([metar.windDirDeg, metar.windSpeedKt, metar.gustKt], [150, 19, 27]);
    assert.equal(metar.visibilityM, 16093);
    assert.deepEqual(metar.clouds, [{ cover: 'SCT', baseM: 2591 }, { cover: 'OVC', baseM: 3658 }]);
    assert.deepEqual([metar.skyCover, metar.ceilingM], ['OVC', 3658]);
    assert.deepEqual([metar.mslpHpa, metar.altimeterHpa, metar.precip1hMm], [1003.7, 1005.1, 0]);
    assert.match(metar.metar, /^METAR KOKC 280052Z 15019G27KT/);
    assert.equal(metar.weather, null);
});

test('reads weather from the METAR text, and SPECI and SYNOP rows', () => {
    const [synop, , metar, speci, speci2] = parseGhcnhPsv(PSV);
    assert.equal(synop.reportType, 'SYNOP');
    assert.equal(synop.metar, null);
    // A SYNOP carries manual present weather only (RA:61).
    assert.equal(synop.weather, 'RA');
    assert.equal(synop.precip1hMm, null);
    assert.equal(metar.weather, '-TSRA');
    assert.equal(speci.reportType, 'SPECI');
    assert.equal(speci.precip1hMm, null);
    assert.equal(speci2.weather, 'TSRA BR');
    assert.deepEqual(speci2.clouds.map((c) => c.cover), ['FEW', 'BKN', 'OVC']);
    assert.equal(speci2.ceilingM, 1006);
});

test('drops a value that failed quality control, keeps the rest of the row', () => {
    const [header, ...rows] = PSV.trim().split('\n');
    const names = header.split('|');
    const fields = rows[1].split('|');
    fields[names.indexOf('temperature_Quality_Code')] = 'c';
    fields[names.indexOf('wind_speed')] = '-9999';
    const [ob] = parseGhcnhPsv(`${header}\n${fields.join('|')}\n`);
    assert.equal(ob.tempC, null);
    assert.equal(ob.windSpeedKt, null);
    assert.equal(ob.dewpointC, 18.9);
});

test('reads the station list, ids with a hyphen included', () => {
    const stations = parseGhcnhStations(fixture('ghcnh-station-list.csv'));
    assert.deepEqual(stations.map((s) => s.id), ['ACL000BARA9', 'ACM00078861', 'ACU55-00189', 'USW00013967']);
    assert.deepEqual(stations[3], {
        id: 'USW00013967',
        name: 'OKLAHOMA CY WILL ROGERS WORLD',
        lat: 35.3883,
        lon: -97.6003,
        elevationM: 389.8,
        state: 'OK',
        icao: 'KOKC',
        wmoId: '72353',
        country: 'US',
    });
    assert.equal(stations[1].icao, null);
});

function fakeFetch(files, seen = []) {
    return async (url) => {
        seen.push(String(url));
        const body = files[String(url)];
        return body === undefined ? new Response('', { status: 404 }) : new Response(body, { status: 200 });
    };
}

test('fetches a year, treats a missing year as empty and filters a range', async () => {
    const seen = [];
    const fetch = fakeFetch({ [ghcnhUrl('USW00013967', 2024)]: PSV }, seen);
    assert.equal((await fetchGhcnhYear('USW00013967', 2024, { fetch })).length, 5);
    assert.deepEqual(await fetchGhcnhYear('USW00013967', 2023, { fetch }), []);
    const range = { startMs: Date.UTC(2023, 11, 31), endMs: Date.UTC(2024, 3, 28, 1, 50) };
    const obs = await fetchGhcnhRange('USW00013967', range, { fetch });
    assert.deepEqual(obs.map((o) => new Date(o.timeMs).toISOString().slice(11, 16)), ['00:00', '00:52', '01:47']);
    assert.ok(seen.includes(ghcnhUrl('USW00013967', 2023)));
    await assert.rejects(
        fetchGhcnhRange('USW00013967', { startMs: Date.UTC(2020, 0, 1), endMs: Date.UTC(2024, 0, 1) }, { fetch }),
        /more than 3 years/,
    );
});

test('fetches the station list and fails on a server error', async () => {
    const fetch = fakeFetch({ [ghcnhStationsUrl()]: fixture('ghcnh-station-list.csv') });
    assert.equal((await fetchGhcnhStations({ fetch })).length, 4);
    const broken = async () => new Response('', { status: 500 });
    await assert.rejects(fetchGhcnhYear('USW00013967', 2024, { fetch: broken }), /HTTP 500/);
    await assert.rejects(fetchGhcnhStations({ fetch: broken }), /HTTP 500/);
});

test('registers GHCNh as a browser-readable observation archive', () => {
    const entry = OBS_SOURCES.find((s) => s.id === 'ghcnh');
    assert.equal(entry.origin, 'https://noaa-ghcnh-pds.s3.amazonaws.com');
    assert.equal(entry.corsVerifiedOn, '2026-12-02');
    assert.equal(archiveCovers(entry, Date.UTC(1950, 0, 1)), true);
});
