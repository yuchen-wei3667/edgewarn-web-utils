import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    fetchIemMcdsAt,
    fetchIemOutlooksAt,
    fetchIemText,
    fetchIemWarnings,
    iemMcdsAtUrl,
    iemOutlooksAtUrl,
    iemTextUrl,
    iemWarningsUrl,
    parseIemMcds,
    parseIemOutlooks,
    parseIemTextProducts,
    parseIemTime,
    parseIemWarnings,
    resolveDayHourMinute,
} from '@edgewarn/web-utils/net';

// Hand-built in the answer shapes the services return; IEM could not be reached from the test environment.
const fixture = (name) => readFileSync(new URL(`./fixtures/iem/${name}`, import.meta.url), 'utf8');
const sbw = JSON.parse(fixture('sbw-oun-20240428.json'));
const mcds = JSON.parse(fixture('spcmcd-okc.json'));
const outlooks = JSON.parse(fixture('spcoutlook-okc.json'));
const afos = fixture('afos-toroun.txt');
const T = (s) => Date.parse(s);

test('reads the time styles IEM uses', () => {
    assert.equal(parseIemTime('2024-04-28T02:20:00Z'), T('2024-04-28T02:20:00Z'));
    assert.equal(parseIemTime('2024-04-28T02:20Z'), T('2024-04-28T02:20:00Z'));
    assert.equal(parseIemTime('2024-04-28 02:20'), T('2024-04-28T02:20:00Z'));
    assert.equal(parseIemTime('202404280220'), T('2024-04-28T02:20:00Z'));
    assert.equal(parseIemTime('M'), null);
    assert.equal(parseIemTime(null), null);
});

test('builds the warning, discussion, outlook and text requests', () => {
    assert.equal(
        iemWarningsUrl({ validAtMs: T('2024-04-28T02:30:00Z') }),
        'https://mesonet.agron.iastate.edu/geojson/sbw.py?ts=2024-04-28T02%3A30%3A00Z',
    );
    assert.match(
        iemWarningsUrl(
            { startMs: T('2024-04-28T00:00:00Z'), endMs: T('2024-04-28T06:00:00Z') },
            'https://p.example',
        ),
        /^https:\/\/p\.example\/geojson\/sbw\.py\?sts=2024-04-28T00%3A00%3A00Z&ets=2024-04-28T06%3A00%3A00Z$/,
    );
    assert.throws(() => iemWarningsUrl({ startMs: 2, endMs: 1 }), /ends before/);
    assert.equal(
        iemMcdsAtUrl(35.39, -97.6),
        'https://mesonet.agron.iastate.edu/json/spcmcd.py?lat=35.39&lon=-97.6',
    );
    assert.throws(() => iemMcdsAtUrl(95, 0), /out of range/);
    assert.equal(
        iemOutlooksAtUrl({ lat: 35.39, lon: -97.6 }),
        'https://mesonet.agron.iastate.edu/json/spcoutlook.py?lat=35.39&lon=-97.6&day=1&cat=categorical',
    );
    assert.match(
        iemOutlooksAtUrl({ lat: 1, lon: 1, day: 2, category: 'tornado', validAtMs: 0 }),
        /day=2&cat=tornado&time=1970/,
    );
    assert.throws(() => iemOutlooksAtUrl({ lat: 1, lon: 1, day: 9 }), /1 to 8/);
    const text = new URL(
        iemTextUrl({ pil: 'TOROUN', startMs: T('2024-04-28T00:00:00Z'), endMs: T('2024-04-29T00:00:00Z') }),
    );
    assert.equal(text.pathname, '/cgi-bin/afos/retrieve.py');
    assert.deepEqual(Object.fromEntries(text.searchParams), {
        pil: 'TOROUN',
        sdate: '2024-04-28T00:00:00Z',
        edate: '2024-04-29T00:00:00Z',
        fmt: 'text',
        limit: '100',
    });
    assert.throws(() => iemTextUrl({ pil: 'tor oun', startMs: 0, endMs: 0 }), /AWIPS id/);
});

test('reads storm-based warning polygons and their tags', () => {
    const warnings = parseIemWarnings(sbw);
    assert.equal(warnings.length, 2);
    const [tor, svr] = warnings;
    assert.equal(tor.id, 'OUN.TO.W.0042.2024-04-28T02:20:00Z');
    assert.equal(tor.eventKey, 'OUN.TO.W.0042.2024');
    assert.equal(tor.name, 'Tornado Warning');
    assert.equal(tor.status, 'NEW');
    assert.equal(tor.issuedMs, T('2024-04-28T02:20:00Z'));
    assert.equal(tor.expiresMs, T('2024-04-28T03:00:00Z'));
    assert.equal(tor.polygonEndMs, T('2024-04-28T03:00:00Z'));
    assert.equal(tor.tags.hailIn, 1.5);
    assert.equal(tor.tags.tornado, 'RADAR INDICATED');
    assert.equal(tor.tags.windKt, null);
    assert.equal(tor.href, '/vtec/f/2024-O-NEW-KOUN-TO-W-0042');
    assert.equal(tor.coordinates[0][0].length, 5);

    assert.equal(svr.eventId, 130);
    assert.equal(svr.status, 'CON');
    assert.equal(svr.tags.windKt, 70);
    assert.equal(svr.tags.damage, null);
    assert.equal(svr.isPds, true);
    assert.equal(svr.isEmergency, false);
    assert.equal(svr.coordinates.length, 1, 'a Polygon reads as a one-part MultiPolygon');
    assert.deepEqual(parseIemWarnings({}), []);
});

test('reads mesoscale discussions and outlooks at a point', () => {
    const [mcd, older] = parseIemMcds(mcds);
    assert.equal(parseIemMcds(mcds).length, 2);
    assert.equal(mcd.number, 512);
    assert.equal(mcd.issuedMs, T('2024-04-28T01:41:00Z'));
    assert.equal(mcd.mostProbableTornado, '95-135 MPH');
    assert.equal(mcd.mostProbableGust, null);
    assert.equal(older.number, 498);
    assert.equal(older.watchConfidence, 80);
    assert.equal(older.issuedMs, T('2024-04-27T19:05:00Z'));

    const rows = parseIemOutlooks(outlooks);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
        day: 1,
        category: 'CATEGORICAL',
        threshold: 'MDT',
        issuedMs: T('2024-04-28T01:00:00Z'),
        expiresMs: T('2024-04-28T12:00:00Z'),
        productIssuedMs: T('2024-04-28T00:55:00Z'),
    });
    assert.equal(rows[1].category, 'CATEGORICAL');
});

test('splits a text answer into products and dates their headings', () => {
    const products = parseIemTextProducts(afos, T('2024-04-28T12:00:00Z'));
    assert.equal(products.length, 2);
    assert.deepEqual(products[0].wmo, { ttaaii: 'WFUS54', cccc: 'KOUN', ddhhmm: '280220' });
    assert.equal(products[0].awipsId, 'TOROUN');
    assert.equal(products[0].issuedMs, T('2024-04-28T02:20:00Z'));
    assert.match(products[0].text, /^000\nWFUS54 KOUN 280220\nTOROUN\n/);
    assert.match(products[0].text, /\$\$$/);
    // Day 31 is not in April, so it resolves to the end of March.
    assert.equal(products[1].issuedMs, T('2024-03-31T23:55:00Z'));
    assert.equal(resolveDayHourMinute('010005', T('2024-04-30T23:00:00Z')), T('2024-05-01T00:05:00Z'));
    assert.equal(resolveDayHourMinute('012500', 0), null);
    assert.equal(parseIemTextProducts('Plain text\nno framing').length, 1);
});

test('fetches through the injected fetch with the base URL', async () => {
    const urls = [];
    const answer = (body) => async (url) => {
        urls.push(String(url));
        return typeof body === 'string' ? new Response(body) : Response.json(body);
    };
    const base = 'https://proxy.example/iem';
    assert.equal((await fetchIemWarnings({ validAtMs: 0 }, { fetch: answer(sbw), baseUrl: base })).length, 2);
    assert.equal((await fetchIemMcdsAt(35, -97, { fetch: answer(mcds), baseUrl: base })).length, 2);
    assert.equal(
        (await fetchIemOutlooksAt({ lat: 35, lon: -97 }, { fetch: answer(outlooks), baseUrl: base })).length,
        2,
    );
    const range = { pil: 'TOROUN', startMs: T('2024-04-28T00:00:00Z'), endMs: T('2024-04-29T00:00:00Z') };
    const text = await fetchIemText(range, { fetch: answer(afos), baseUrl: base });
    assert.equal(text[0].issuedMs, T('2024-04-28T02:20:00Z'));
    assert.ok(urls.every((u) => u.startsWith(`${base}/`)));
    await assert.rejects(
        fetchIemWarnings({ validAtMs: 0 }, { fetch: async () => new Response('', { status: 502 }) }),
        /IEM warning request failed: HTTP 502/,
    );
});
