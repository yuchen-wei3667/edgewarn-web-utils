import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    fetchIsdRange,
    fetchIsdYear,
    isdRemarkMetar,
    isdStationId,
    isdUrl,
    metarWeather,
    parseIsdCsv,
} from '@edgewarn/web-utils/net';

// Oklahoma City Will Rogers, 00 to 03 UTC on 28 Apr 2024, as the bucket serves it.
const csv = readFileSync(new URL('./fixtures/obs/isd-72353013967-20240428.csv', import.meta.url), 'utf8');
const at = (obs, iso) => obs.find((o) => o.timeMs === Date.parse(iso));

test('decodes the coded groups of each report', () => {
    const obs = parseIsdCsv(csv);
    assert.equal(obs.length, 12);
    const ob = at(obs, '2024-04-28T00:52:00Z');
    assert.equal(ob.station, '72353013967');
    assert.equal(ob.reportType, 'METAR');
    assert.equal(ob.lat, 35.38843);
    assert.equal(ob.tempC, 22.8);
    assert.equal(ob.windDirDeg, 150);
    assert.equal(ob.windSpeedKt, 19);
    assert.equal(ob.gustKt, 27);
    assert.equal(ob.altimeterHpa, 1005.1);
    assert.equal(ob.skyCover, 'OVC');
    assert.equal(ob.ceilingM, 3658);
    assert.deepEqual(ob.clouds, [{ cover: 'SCT', baseM: 2591 }, { cover: 'OVC', baseM: 3658 }]);
    assert.equal(ob.mslpHpa, 1003.7);
    assert.equal(ob.precip1hMm, 0);
    assert.equal(ob.weather, null);
    assert.match(ob.metar, /^METAR KOKC 280052Z 15019G27KT 10SM SCT085 OVC120 23\/19 A2968/);
});

test('reads specials, calm wind, ceilings, weather and SYNOP rows', () => {
    const obs = parseIsdCsv(csv);
    const speci = at(obs, '2024-04-28T02:33:00Z');
    assert.equal(speci.reportType, 'SPECI');
    assert.equal(speci.weather, '+TSRA BR');
    assert.equal(speci.precip1hMm, 5);
    assert.equal(speci.visibilityM, 1609);
    assert.equal(speci.gustKt, 25);
    assert.equal(speci.mslpHpa, null);
    const calm = at(obs, '2024-04-28T02:44:00Z');
    assert.equal(calm.windSpeedKt, 0);
    assert.equal(calm.windDirDeg, null);
    assert.equal(at(obs, '2024-04-28T01:47:00Z').weather, '-TSRA');
    const synop = at(obs, '2024-04-28T00:00:00Z');
    assert.equal(synop.reportType, 'SYNOP');
    assert.equal(synop.metar, null);
    assert.equal(synop.skyCover, null);
    assert.equal(synop.windSpeedKt, 24);
});

test('weather groups skip runway ranges and remarks', () => {
    assert.equal(metarWeather('METAR KOKC 280230Z 20019G25KT 1 3/4SM R35R/3000VP6000FT TSRA BR FEW022 BKN040CB 19/17 A2971 RMK AO2 PK WND -RA'), 'TSRA BR');
    assert.equal(metarWeather('KDFW 010053Z 18005KT VCSH VCTS SCT050 25/20 A2992'), 'VCSH VCTS');
    assert.equal(metarWeather('KDFW 010053Z 18005KT 10SM CLR 25/20 A2992'), null);
    assert.equal(isdRemarkMetar('SYN098 72353 11666'), null);
});

test('reads a station-year from the bucket and keeps a range', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push([url, new Headers(init.headers).has('User-Agent')]);
        return url.includes('/2024/') ? new Response(csv) : new Response('NoSuchKey', { status: 404 });
    };
    assert.equal(isdStationId(723530, 13967), '72353013967');
    assert.equal(isdUrl('72353013967', 2024), 'https://noaa-global-hourly-pds.s3.amazonaws.com/2024/72353013967.csv');
    assert.throws(() => isdUrl('../x', 2024), /Not an ISD station id/);
    assert.deepEqual(await fetchIsdYear('72353013967', 2025, { fetch }), []);
    const obs = await fetchIsdRange('72353013967', { startMs: Date.parse('2024-04-28T02:30:00Z'), endMs: Date.parse('2024-04-28T02:45:00Z') }, { fetch });
    assert.deepEqual(obs.map((o) => new Date(o.timeMs).toISOString().slice(11, 16)), ['02:30', '02:33', '02:37', '02:44']);
    assert.deepEqual(calls.at(-1), ['https://noaa-global-hourly-pds.s3.amazonaws.com/2024/72353013967.csv', false]);
    await assert.rejects(fetchIsdRange('72353013967', { startMs: Date.UTC(2020, 0), endMs: Date.UTC(2024, 0) }, { fetch }), /more than 3 years/);
    await assert.rejects(fetchIsdYear('72353013967', 2024, { fetch: async () => new Response('', { status: 500 }) }), /HTTP 500/);
});
