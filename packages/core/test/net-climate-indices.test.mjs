import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CLIMATE_INDICES,
    CLIMATE_SOURCES,
    climateIndexAt,
    climateIndexUrl,
    fetchClimateIndex,
    parseClimateIndex,
    parseMonthlyIndex,
    parseOni,
    parsePslTable,
} from '@edgewarn/web-utils/net';

// Rows in each file's layout: ONI and the CPC monthly files as CPC serves them, and a PSL table with its
// year line, a short final year and the trailing missing-value line and notes.
const ONI = ` SEAS  YR   TOTAL   ANOM
 DJF 1950  25.01  -1.32
 JFM 1950  25.21  -1.30
 NDJ 2025  25.92  -0.55
 DJF 2026  26.20  -0.31
`;
const AO = ` 1950    1   -0.0603
 1950    2    0.6268
 1950    3  -0.81000E-02
 2026    9    1.1556
`;
const MEI = `  1979  2026
  1979    0.47    0.29   -0.05    0.21    0.27   -0.11   -0.11    0.47    0.38    0.23    0.53    0.63
  2026   -0.77   -0.60   -0.40    0.10    0.45    0.80    1.10    1.35    1.50 -999.00 -999.00 -999.00
  -999.00
  Multivariate ENSO Index Version 2 (MEI.v2)
  https://psl.noaa.gov/enso/mei
`;

test('builds each index URL on its provider or a proxy', () => {
    assert.equal(climateIndexUrl('oni'), 'https://www.cpc.ncep.noaa.gov/data/indices/oni.ascii.txt');
    assert.equal(climateIndexUrl('mei', { pslBaseUrl: '/api/psl' }), '/api/psl/enso/mei/data/meiv2.data');
    assert.equal(
        climateIndexUrl('nao', { cpcBaseUrl: '/api/cpc' }),
        '/api/cpc/products/precip/CWlink/pna/norm.nao.monthly.b5001.current.ascii',
    );
    assert.throws(() => climateIndexUrl('soi'), /No climate index/);
    assert.deepEqual(Object.keys(CLIMATE_INDICES), ['oni', 'mei', 'ao', 'nao', 'pna']);
});

test('ONI seasons centre on their middle month and keep the anomaly', () => {
    const v = parseOni(ONI);
    assert.deepEqual(
        v.map((x) => [x.year, x.month, x.value]),
        [
            [1950, 1, -1.32],
            [1950, 2, -1.3],
            [2025, 12, -0.55],
            [2026, 1, -0.31],
        ],
    );
    assert.equal(v[0].timeMs, Date.UTC(1950, 0, 1));
});

test('CPC monthly files read year, month and value, Fortran exponents included', () => {
    const v = parseMonthlyIndex(AO);
    assert.equal(v.length, 4);
    assert.equal(v[2].value, -0.0081);
    assert.deepEqual([v[3].year, v[3].month, v[3].value], [2026, 9, 1.1556]);
});

test('PSL tables read twelve values a year and drop the missing ones and the notes', () => {
    const v = parsePslTable(MEI);
    assert.equal(v.length, 12 + 9);
    assert.deepEqual([v[0].year, v[0].month, v[0].value], [1979, 1, 0.47]);
    assert.deepEqual([v.at(-1).year, v.at(-1).month, v.at(-1).value], [2026, 9, 1.5]);
    const series = parseClimateIndex('mei', MEI);
    assert.equal(series.label, 'Multivariate ENSO Index v2');
    assert.equal(climateIndexAt(series, 2026, 6), 0.8);
    assert.equal(climateIndexAt(series, 2026, 10), null);
});

test('fetches an index and reports a failed request', async () => {
    const seen = [];
    const fetcher = async (url) => {
        seen.push(String(url));
        return new Response(ONI);
    };
    const s = await fetchClimateIndex('oni', { fetch: fetcher, userAgent: null });
    assert.equal(s.id, 'oni');
    assert.equal(s.values.length, 4);
    assert.deepEqual(seen, ['https://www.cpc.ncep.noaa.gov/data/indices/oni.ascii.txt']);
    await assert.rejects(
        fetchClimateIndex('pna', { fetch: async () => new Response('', { status: 503 }), userAgent: null }),
        /Pacific\/North American pattern request failed: HTTP 503/,
    );
});

test('the registry lists both index hosts as read through a proxy', () => {
    for (const id of ['cpc-indices', 'psl-indices']) {
        const e = CLIMATE_SOURCES.find((s) => s.id === id);
        assert.ok(e, id);
        assert.equal(e.corsVerifiedOn, null);
    }
});
