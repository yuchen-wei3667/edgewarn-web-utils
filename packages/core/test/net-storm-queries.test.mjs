import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    filterReports,
    isSevereReport,
    lsrToReport,
    parseIemWarnings,
    spcToReport,
    unwarnedReports,
    verificationSummary,
    verifyWarnings,
    warningsAt,
} from '@edgewarn/web-utils/net';

const T = (s) => Date.parse(s);
// A tornado warning (a box, 02:20 to 03:00 UTC) and a severe thunderstorm warning (a triangle, 02:05 to 02:45).
const warnings = parseIemWarnings(
    JSON.parse(readFileSync(new URL('./fixtures/iem/sbw-oun-20240428.json', import.meta.url), 'utf8')),
);
const TO = warnings.find((w) => w.phenomena === 'TO');
const SV = warnings.find((w) => w.phenomena === 'SV');

let n = 0;
const lsr = (type, typetext, lat, lon, valid, magf = null, unit = null, source = 'Trained Spotter') => ({
    id: `lsr${n++}`,
    type: 'Feature',
    properties: {
        wfo: 'OUN',
        type,
        magf,
        county: 'Oklahoma',
        typetext,
        state: 'OK',
        remark: null,
        city: 'Somewhere',
        source,
        unit,
        valid,
        lon,
        lat,
        qualifier: null,
        product_id: 'x',
        st: 'OK',
        magnitude: magf === null ? '' : String(magf),
    },
    geometry: { type: 'Point', coordinates: [lon, lat] },
});

const reports = [
    lsr('T', 'TORNADO', 35.4, -97.5, '2024-04-28T02:31:00Z'),
    lsr('H', 'HAIL', 35.1, -97.65, '2024-04-28 02:10', 1.75, 'INCH'),
    lsr('H', 'HAIL', 35.1, -97.65, '2024-04-28 02:15', 0.75, 'INCH'),
    lsr('G', 'TSTM WND GST', 36.0, -97.0, '2024-04-28 02:30', 65, 'MPH'),
    lsr('C', 'FUNNEL CLOUD', 35.4, -97.5, '2024-04-28 02:25'),
    lsr('T', 'TORNADO', 35.45, -97.45, '2024-04-28 03:05'),
    lsr('D', 'TSTM WND DMG', 35.05, -97.7, '2024-04-28 02:40'),
].map(lsrToReport);

test('local storm reports come to one shape', () => {
    const [tor, hail, , gust, funnel, , dmg] = reports;
    assert.equal(tor.kind, 'tornado');
    assert.equal(tor.timeMs, T('2024-04-28T02:31:00Z'));
    assert.equal(hail.hailIn, 1.75);
    assert.equal(hail.timeMs, T('2024-04-28T02:10:00Z'));
    assert.ok(Math.abs(gust.windKt - 56.48) < 0.01);
    assert.equal(funnel.kind, 'other');
    assert.equal(dmg.damage, true);
    assert.equal(dmg.windKt, null);
    assert.equal(lsrToReport(lsr('H', 'HAIL', 35, -97, 'not a time')), null);
    assert.equal(
        lsrToReport(lsr('G', 'MARINE TSTM WIND', 35, -97, '2024-04-28 02:00', 40, 'KTS')).windKt,
        40,
    );
});

test('the severe criteria', () => {
    const [tor, hail, small, gust, funnel] = reports;
    assert.deepEqual([tor, hail, small, gust, funnel].map(isSevereReport), [true, true, false, true, false]);
    const weak = lsrToReport(lsr('G', 'TSTM WND GST', 35, -97, '2024-04-28 02:00', 50, 'MPH'));
    assert.equal(isSevereReport(weak), false);
});

test('SPC reports take their date from the convective day', () => {
    const feature = (reportType, valid, magnitude) => ({
        id: 'x',
        type: 'Feature',
        properties: {
            reportType,
            reportTypeLabel: reportType,
            magnitude,
            location: 'X',
            county: 'Y',
            state: 'OK',
            lat: 35,
            lon: -97,
            comments: null,
            valid,
            displayTime: '',
        },
        geometry: { type: 'Point', coordinates: [-97, 35] },
    });
    const day = T('2024-04-27T00:00:00Z');
    assert.equal(spcToReport(feature('hail', '2210', '1.75 in'), day).timeMs, T('2024-04-27T22:10:00Z'));
    assert.equal(spcToReport(feature('hail', '0215', '1.00 in'), day).timeMs, T('2024-04-28T02:15:00Z'));
    assert.equal(spcToReport(feature('hail', '0215', '1.00 in'), day).hailIn, 1);
    assert.ok(Math.abs(spcToReport(feature('wind', '2300', '65 mph'), day).windKt - 56.48) < 0.01);
    assert.equal(spcToReport(feature('wind', '2300', null), day).damage, true);
    assert.equal(spcToReport(feature('tornado', '9999', null), day), null);
});

test('filters by area, time, kind and severity', () => {
    const box = { west: -98, south: 35, east: -97.4, north: 35.6 };
    assert.equal(filterReports(reports, { area: box }).length, 6);
    const tri = { type: 'MultiPolygon', coordinates: SV.coordinates };
    assert.deepEqual(
        filterReports(reports, { area: tri }).map((r) => r.id),
        ['lsr1', 'lsr2', 'lsr6'],
    );
    const range = { startMs: T('2024-04-28T02:15:00Z'), endMs: T('2024-04-28T02:31:00Z') };
    assert.deepEqual(
        filterReports(reports, { range }).map((r) => r.id),
        ['lsr2', 'lsr4', 'lsr3'],
    );
    assert.deepEqual(
        filterReports(reports, { kinds: ['hail'], severeOnly: true }).map((r) => r.id),
        ['lsr1'],
    );
});

test('warnings in effect at a place and time', () => {
    assert.deepEqual(warningsAt(warnings, 35.4, -97.5, T('2024-04-28T02:30:00Z')), [TO]);
    assert.deepEqual(warningsAt(warnings, 35.4, -97.5, T('2024-04-28T03:00:00Z')), []);
    assert.deepEqual(warningsAt(warnings, 35.1, -97.65, T('2024-04-28T02:30:00Z')), [SV]);
    assert.deepEqual(warningsAt(warnings, 35.1, -97.65, T('2024-04-28T02:30:00Z'), ['TO']), []);
    // Before the severe polygon began, though after the product was issued.
    assert.deepEqual(warningsAt(warnings, 35.1, -97.65, T('2024-04-28T02:00:00Z')), []);
});

test('verification: hits, lead times and misses', () => {
    const [to, sv] = [TO, SV].map((w) => verifyWarnings([w], reports)[0]);
    assert.equal(to.verified, true);
    assert.deepEqual(
        to.reports.map((r) => r.id),
        ['lsr0'],
    );
    assert.equal(to.leadMinutes, 11);
    assert.deepEqual(
        sv.reports.map((r) => r.id),
        ['lsr1', 'lsr6'],
    );
    assert.equal(sv.leadMinutes, 5);

    // A report a little after the polygon ended counts with grace.
    assert.equal(verifyWarnings([TO], reports, { graceMinutes: 10 })[0].reports.length, 2);
    // Sub-severe hail counts when asked.
    assert.equal(verifyWarnings([SV], reports, { severeOnly: false })[0].reports.length, 3);

    assert.deepEqual(
        unwarnedReports(reports, warnings).map((r) => r.id),
        ['lsr3', 'lsr5'],
    );
    assert.deepEqual(
        unwarnedReports(reports, warnings, { graceMinutes: 10 }).map((r) => r.id),
        ['lsr3'],
    );

    const s = verificationSummary(warnings, reports);
    assert.deepEqual(s, {
        warnings: 2,
        verified: 2,
        successRatio: 1,
        reports: 5,
        warned: 3,
        pod: 0.6,
        meanLeadMinutes: 8,
    });
    assert.equal(verificationSummary([], []).successRatio, null);
    assert.equal(verificationSummary([], []).pod, null);
});
