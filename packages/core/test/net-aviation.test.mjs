import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    AVIATION_SOURCES,
    airSigmetUrl,
    fetchAirSigmets,
    fetchGAirmets,
    fetchPireps,
    fetchTafs,
    flightCategory,
    gAirmetUrl,
    hazardValidAt,
    isigmetUrl,
    parseAirSigmets,
    parseGAirmets,
    parseInternationalSigmets,
    parsePireps,
    parseTafs,
    pirepUrl,
    tafAt,
    tafUrl,
    validateDataSources,
} from '@edgewarn/web-utils/net';

// Replies in the shape of AWC's `/api/data/*?format=json` (key sets from live replies on 1 Dec 2026,
// values edited to be short), including the loose typing the API uses: ISO or epoch times, numbers as
// strings, nested rings for `AREAS`, and rows the parsers must skip.
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/awc/${name}`, import.meta.url), 'utf8'));
const iso = (ms) => new Date(ms).toISOString().slice(0, 16);

test('builds API URLs with a JSON format and checked parameters', () => {
    assert.equal(
        tafUrl({ ids: ['kokc', 'KTUL'] }),
        'https://aviationweather.gov/api/data/taf?ids=KOKC%2CKTUL&format=json',
    );
    assert.equal(
        tafUrl({ bbox: [33, -100, 37, -94], atMs: Date.UTC(2024, 3, 28, 3) }, '/api/awc'),
        '/api/awc/api/data/taf?bbox=33%2C-100%2C37%2C-94&date=2024-04-28T03%3A00%3A00Z&time=valid&format=json',
    );
    assert.equal(pirepUrl({ ageHours: 2 }), 'https://aviationweather.gov/api/data/pirep?age=2&format=json');
    assert.equal(airSigmetUrl({ hazard: 'CONV' }), 'https://aviationweather.gov/api/data/airsigmet?hazard=conv&format=json');
    assert.equal(isigmetUrl(), 'https://aviationweather.gov/api/data/isigmet?format=json');
    assert.equal(gAirmetUrl({ type: 'zulu' }), 'https://aviationweather.gov/api/data/gairmet?type=zulu&format=json');
    assert.throws(() => tafUrl({}), /ids or a box/);
    assert.throws(() => tafUrl({ ids: ['K/../X'] }), /ICAO/);
    assert.throws(() => tafUrl({ bbox: [40, 0, 30, 1] }), /minLat/);
    assert.throws(() => airSigmetUrl({ hazard: 'a&b' }), /hazard/);
});

test('reads a TAF and its periods with ceilings and flight categories', () => {
    const [taf] = parseTafs(fixture('taf.json'));
    assert.equal(taf.station, 'KOKC');
    assert.equal(taf.issueTimeMs, Date.UTC(2026, 11, 1, 17, 20));
    assert.equal(iso(taf.validFromMs), '2026-12-01T18:00');
    assert.equal(taf.periods.length, 4);
    const [first, fm, tempo, becmg] = taf.periods;
    assert.equal(first.change, null);
    assert.equal(first.visibilitySm, 6);
    assert.equal(first.visibilityPlus, true);
    assert.equal(first.gustKt, 18);
    assert.equal(first.ceilingFt, null);
    assert.equal(first.category, 'VFR');
    assert.equal(fm.ceilingFt, 2500);
    assert.equal(fm.category, 'MVFR');
    assert.equal(tempo.change, 'TEMPO');
    assert.equal(tempo.weather, '-RA');
    assert.equal(tempo.category, 'IFR');
    assert.equal(becmg.variableWind, true);
    assert.equal(becmg.windDirDeg, null);
    assert.equal(iso(becmg.becomingMs), '2026-12-02T12:00');
});

test('the conditions at a time apply BECMG changes and list TEMPO groups beside them', () => {
    const [taf] = parseTafs(fixture('taf.json'));
    const early = tafAt(taf, Date.UTC(2026, 11, 1, 20));
    assert.equal(early.prevailing.windSpeedKt, 11);
    assert.equal(early.temporary.length, 0);
    const night = tafAt(taf, Date.UTC(2026, 11, 2, 4));
    assert.equal(night.prevailing.windDirDeg, 170);
    assert.deepEqual(night.temporary.map((p) => p.change), ['TEMPO']);
    const late = tafAt(taf, Date.UTC(2026, 11, 2, 13));
    assert.equal(late.prevailing.variableWind, true);
    assert.equal(late.prevailing.windSpeedKt, 3);
    assert.equal(late.prevailing.ceilingFt, 2500, 'a BECMG group with no clouds keeps the clouds before it');
    assert.equal(tafAt(taf, Date.UTC(2026, 11, 3)).prevailing, null);
});

test('flight categories follow the FAA limits', () => {
    assert.equal(flightCategory(null, null), null);
    assert.equal(flightCategory(400, 10), 'LIFR');
    assert.equal(flightCategory(5000, 0.5), 'LIFR');
    assert.equal(flightCategory(900, 10), 'IFR');
    assert.equal(flightCategory(3000, 10), 'MVFR');
    assert.equal(flightCategory(null, 5), 'MVFR');
    assert.equal(flightCategory(3100, 6), 'VFR');
});

test('reads pilot reports with turbulence and icing layers in feet', () => {
    const [cat, ice] = parsePireps(fixture('pirep.json'));
    assert.equal(cat.altitudeFt, 35000);
    assert.equal(cat.urgent, false);
    assert.deepEqual(cat.turbulence, [{ intensity: 'MOD', type: 'CAT', frequency: 'OCNL', baseFt: 34000, topFt: 37000 }]);
    assert.equal(cat.icing.length, 0);
    assert.equal(cat.windSpeedKt, 85);
    assert.equal(ice.timeMs, Date.UTC(2026, 11, 1, 16, 15));
    assert.equal(ice.lat, 37.6);
    assert.equal(ice.altitudeFt, null);
    assert.equal(ice.urgent, true);
    assert.deepEqual(ice.icing, [{ intensity: 'LGT-MOD', type: 'RIME', frequency: null, baseFt: 6000, topFt: 8000 }]);
    assert.equal(parsePireps(fixture('pirep.json')).length, 2);
});

test('reads domestic SIGMETs and AIRMETs with their rings and altitudes', () => {
    const list = parseAirSigmets(fixture('airsigmet.json'));
    assert.equal(list.length, 2);
    const [conv, tango] = list;
    assert.equal(conv.type, 'SIGMET');
    assert.equal(conv.hazard, 'CONVECTIVE');
    assert.equal(conv.series, '46E');
    assert.equal(conv.topFt, 38000);
    assert.equal(conv.baseFt, null);
    assert.equal(conv.movementDirDeg, 220);
    assert.equal(conv.rings[0].length, 5);
    assert.deepEqual(conv.rings[0][0], [-80.1, 30.2]);
    assert.equal(tango.validFromMs, Date.UTC(2026, 11, 1, 15));
    assert.equal(tango.topFt, 18000);
    assert.equal(tango.baseFt, 0);
    assert.deepEqual(tango.rings, []);
    assert.equal(hazardValidAt(conv, Date.UTC(2026, 11, 1, 18)), true);
    assert.equal(hazardValidAt(conv, Date.UTC(2026, 11, 1, 20)), false);
});

test('reads international SIGMETs, multi-part areas included', () => {
    const [va, turb] = parseInternationalSigmets(fixture('isigmet.json'));
    assert.equal(va.fir, 'SEFG');
    assert.equal(va.hazard, 'VA');
    assert.equal(va.qualifier, 'ERUPTION MT REVENTADOR');
    assert.equal(va.movementDir, 'SE');
    assert.equal(va.movementSpeedKt, 5);
    assert.equal(va.rings.length, 1);
    assert.equal(turb.geometry, 'AREAS');
    assert.equal(turb.rings.length, 2);
    assert.equal(turb.topFt, 30000);
    assert.equal(turb.change, 'WKN');
});

test('reads G-AIRMET snapshots with string coordinates and freezing-level bounds', () => {
    const [fzl, ice] = parseGAirmets(fixture('gairmet.json'));
    assert.equal(fzl.hazard, 'FZLVL');
    assert.equal(fzl.geometry, 'LINE');
    assert.equal(fzl.levelFt, 4000);
    assert.deepEqual(fzl.points[0], [-134.59, 43.44]);
    assert.equal(fzl.issueTimeMs, 1796115600 * 1000);
    assert.equal(ice.topFt, 22000);
    assert.equal(ice.baseFt, null);
    assert.equal(ice.baseIsFreezingLevel, true);
    assert.equal(ice.severity, 'MOD');
    assert.equal(hazardValidAt(ice, Date.UTC(2026, 11, 1, 16, 30)), true);
    assert.equal(hazardValidAt(ice, Date.UTC(2026, 11, 1, 17)), false);
});

test('fetches through the client and reads an empty answer as nothing', async () => {
    const seen = [];
    const files = {
        taf: fixture('taf.json'),
        pirep: fixture('pirep.json'),
        airsigmet: fixture('airsigmet.json'),
    };
    const fetcher = async (url) => {
        seen.push(String(url));
        const product = /\/api\/data\/(\w+)\?/.exec(String(url))[1];
        if (product === 'gairmet') return new Response(null, { status: 204 });
        return new Response(JSON.stringify(files[product]));
    };
    const config = { fetch: fetcher, userAgent: null };
    assert.equal((await fetchTafs({ ids: ['KOKC'] }, config)).length, 1);
    const pireps = await fetchPireps({}, config);
    assert.deepEqual(pireps.map((p) => p.aircraft), ['C172', 'B737'], 'oldest first');
    assert.equal((await fetchAirSigmets({}, config)).length, 2);
    assert.deepEqual(await fetchGAirmets({}, config), []);
    assert.ok(seen.every((u) => u.startsWith('https://aviationweather.gov/api/data/')));
    await assert.rejects(fetchTafs({ ids: ['KOKC'] }, { fetch: async () => new Response('', { status: 502 }), userAgent: null }), /HTTP 502/);
});

test('the registry lists the five AWC products as live-only and read through a proxy', () => {
    assert.deepEqual(AVIATION_SOURCES.map((e) => e.id), ['awc-taf', 'awc-pirep', 'awc-airsigmet', 'awc-isigmet', 'awc-gairmet']);
    assert.deepEqual(validateDataSources(AVIATION_SOURCES), []);
    assert.ok(AVIATION_SOURCES.every((e) => e.kind === 'aviation' && !e.history && e.corsVerifiedOn === null));
});
