import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    fetchNormals,
    normalValue,
    normalsDayKey,
    normalsRow,
    normalsUrl,
    parseNormalsCsv,
} from '@edgewarn/web-utils/net';

// Six days of Oklahoma City's 1991-2020 daily normals as the bucket serves them, cut to four elements.
const csv = readFileSync(
    new URL('./fixtures/normals/USW00013967-daily-1991-2020.csv', import.meta.url),
    'utf8',
);

test('builds the bucket path for a station, kind and period', () => {
    assert.equal(
        normalsUrl('USW00013967', 'daily'),
        'https://noaa-normals-pds.s3.amazonaws.com/normals-daily/1991-2020/access/USW00013967.csv',
    );
    assert.equal(
        normalsUrl('USW00013967', 'hourly', '1981-2010', 'https://p.example'),
        'https://p.example/normals-hourly/1981-2010/access/USW00013967.csv',
    );
    assert.throws(() => normalsUrl('KOKC', 'daily'), /GHCN station id/);
});

test('reads the station, elements, values and flags', () => {
    const n = parseNormalsCsv(csv);
    assert.equal(n.station, 'USW00013967');
    assert.equal(n.name, 'OKLAHOMA CITY WILL ROGERS AP, OK US');
    assert.equal(n.lat, 35.3889);
    assert.equal(n.lon, -97.6006);
    assert.equal(n.elevationM, 391.7);
    assert.deepEqual(n.elements, [
        'DLY-TMAX-NORMAL',
        'DLY-TMIN-NORMAL',
        'DLY-PRCP-50PCTL',
        'MTD-PRCP-NORMAL',
    ]);
    assert.equal(n.rows.length, 6);
    const jan1 = n.rows[0];
    assert.deepEqual([jan1.month, jan1.day, jan1.hour], [1, 1, null]);
    assert.deepEqual(jan1.values['DLY-TMAX-NORMAL'], {
        value: 48.3,
        measFlag: null,
        compFlag: 'S',
        years: 30,
    });
    assert.equal(jan1.values['DLY-TMIN-NORMAL'].years, 28);
    // The month-to-date precipitation has no Feb 29 value.
    assert.deepEqual(n.rows[2].values['MTD-PRCP-NORMAL'], {
        value: null,
        measFlag: 'M',
        compFlag: null,
        years: 0,
    });
});

test('looks up a day, and keys a time by its UTC month and day', () => {
    const n = parseNormalsCsv(csv);
    assert.equal(normalValue(n, 'DLY-TMAX-NORMAL', { month: 7, day: 15 }), 93.3);
    assert.equal(normalValue(n, 'DLY-TMAX-NORMAL', normalsDayKey(Date.UTC(2024, 1, 29, 18))), 57.5);
    assert.equal(normalValue(n, 'DLY-TMAX-NORMAL', { month: 7, day: 16 }), null);
    assert.equal(normalValue(n, 'NOPE', { month: 7, day: 15 }), null);
    assert.equal(normalsRow(n, { month: 12, day: 31, hour: 5 })?.values['DLY-TMIN-NORMAL'].value, 27.3);
});

test('reads monthly and hourly layouts and the 1981-2010 placeholders', () => {
    const monthly = parseNormalsCsv(
        'STATION,DATE,NAME,month,day,hour,MLY-PRCP-NORMAL,comp_flag_MLY-PRCP-NORMAL\n' +
            'USW00013967,05,OKC,05,99,99,5.04,S\nUSW00013967,06,OKC,06,99,99,-7777,S\n',
    );
    assert.deepEqual([monthly.rows[0].month, monthly.rows[0].day], [5, null]);
    assert.equal(normalValue(monthly, 'MLY-PRCP-NORMAL', { month: 5, day: 20 }), 5.04);
    assert.equal(normalValue(monthly, 'MLY-PRCP-NORMAL', { month: 6 }), 0);
    const hourly = parseNormalsCsv(
        'STATION,NAME,LATITUDE,LONGITUDE,ELEVATION,DATE,HLY-TEMP-NORMAL\n' +
            'USW00013967,OKC,35.3889,-97.6006,391.7,01-01T01:00:00,33.1\n' +
            'USW00013967,OKC,35.3889,-97.6006,391.7,01-01T02:00:00,-8888\n',
    );
    assert.deepEqual([hourly.rows[0].month, hourly.rows[0].day, hourly.rows[0].hour], [1, 1, 1]);
    assert.equal(normalValue(hourly, 'HLY-TEMP-NORMAL', { month: 1, day: 1, hour: 1 }), 33.1);
    assert.equal(normalValue(hourly, 'HLY-TEMP-NORMAL', { month: 1, day: 1, hour: 2 }), null);
});

test('fetches without a user agent and answers null for a missing file', async () => {
    let seen;
    const fetch = async (url, init) => {
        seen = { url: String(url), ua: new Headers(init?.headers).get('User-Agent') };
        return new Response(csv);
    };
    const n = await fetchNormals('USW00013967', 'daily', '1991-2020', { fetch });
    assert.equal(n.rows.length, 6);
    assert.equal(seen.ua, null);
    assert.match(seen.url, /normals-daily\/1991-2020\/access\/USW00013967\.csv$/);
    assert.equal(
        await fetchNormals('USW00099999', 'daily', undefined, {
            fetch: async () => new Response('', { status: 404 }),
        }),
        null,
    );
    await assert.rejects(
        fetchNormals('USW00013967', 'daily', undefined, {
            fetch: async () => new Response('', { status: 500 }),
        }),
        /HTTP 500/,
    );
});
