import test from 'node:test';
import assert from 'node:assert/strict';
import {
    WIND_PROBABILITY_BANDS,
    fetchSurgeBoundary,
    fetchWindProbabilities,
    nhcSurgeImageUrl,
    windProbabilityBand,
} from '@edgewarn/web-utils/net';

// Answers shaped as the service describes its layers (fields `percentage` and `idp_filedate`); the
// service itself was not read for these tests.
const square = (x) => ({ type: 'Polygon', coordinates: [[[x, 20], [x + 1, 20], [x + 1, 21], [x, 20]]] });
const fc = (features, extra = {}) => ({ type: 'FeatureCollection', features, ...extra });

function service(answer) {
    const seen = [];
    const fetch = async (input) => {
        const url = new URL(input);
        seen.push(url);
        return Response.json(answer(url));
    };
    return { fetch, seen };
}

test('reads wind probability bands for a threshold, lowest first, and leaves out unknown bands', async () => {
    const { fetch, seen } = service(() =>
        fc([
            { type: 'Feature', geometry: square(-70), properties: { PERCENTAGE: '>90%', IDP_FILEDATE: 1730000000000 } },
            { type: 'Feature', geometry: square(-72), properties: { percentage: '10-20%', idp_filedate: null } },
            { type: 'Feature', geometry: square(-74), properties: { percentage: 'n/a' } },
        ]),
    );
    const data = await fetchWindProbabilities(50, undefined, { fetch });
    assert.match(seen[0].pathname, /NHC_tropical_weather_summary\/MapServer\/31\/query$/);
    assert.equal(seen[0].searchParams.get('outSR'), '4326');
    assert.deepEqual(
        data.features.map((f) => [f.properties.label, f.properties.minPct, f.properties.maxPct, f.properties.color]),
        [
            ['10-20%', 10, 20, '#38a800'],
            ['>90%', 90, 100, '#a900e6'],
        ],
    );
    assert.equal(data.features[1].properties.fileTimeMs, 1730000000000);
    assert.equal(data.features[0].properties.fileTimeMs, null);
    assert.equal(data.features[0].properties.thresholdKt, 50);
    await assert.rejects(fetchWindProbabilities(40, undefined, { fetch }), /40 kt/);
});

test('pages a large layer and fails on bad answers rather than answering empty', async () => {
    let calls = 0;
    const paged = service((url) => {
        calls++;
        const offset = Number(url.searchParams.get('resultOffset'));
        return offset === 0
            ? fc([{ type: 'Feature', geometry: square(-70), properties: { percentage: '5-10%' } }], { exceededTransferLimit: true })
            : fc([{ type: 'Feature', geometry: square(-71), properties: { percentage: '<5%' } }]);
    });
    assert.equal((await fetchWindProbabilities(34, undefined, { fetch: paged.fetch })).features.length, 2);
    assert.equal(calls, 2);
    await assert.rejects(fetchWindProbabilities(64, undefined, { fetch: service(() => ({ error: { code: 500 } })).fetch }), /Invalid/);
    await assert.rejects(
        fetchWindProbabilities(64, undefined, { fetch: service(() => fc([{ type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] } }])).fetch }),
        /geometry/,
    );
    await assert.rejects(fetchWindProbabilities(64, undefined, { fetch: async () => new Response('', { status: 503 }) }), /503/);
});

test('reads the surge boundary and builds a surge image request', async () => {
    const { fetch, seen } = service(() => fc([{ type: 'Feature', geometry: square(-90), properties: { objectid: 4 } }]));
    const boundary = await fetchSurgeBoundary(undefined, { fetch });
    assert.match(seen[0].pathname, /\/22\/query$/);
    assert.deepEqual(boundary.features[0].properties, {});
    const url = new URL(nhcSurgeImageUrl({ west: -98, south: 24, east: -80, north: 31 }, 1800, 700));
    assert.match(url.pathname, /NHC_tropical_weather_summary\/MapServer\/export$/);
    assert.deepEqual(
        Object.fromEntries(url.searchParams),
        { bbox: '-98,24,-80,31', bboxSR: '4326', imageSR: '4326', size: '1800,700', layers: 'show:24,28', format: 'png32', transparent: 'true', f: 'image' },
    );
    assert.equal(new URL(nhcSurgeImageUrl({ west: 0, south: 0, east: 1, north: 1 }, 1, 1, { tidalMask: false })).searchParams.get('layers'), 'show:24');
    assert.throws(() => nhcSurgeImageUrl({ west: 1, south: 0, east: 0, north: 1 }, 10, 10), /box/);
    assert.throws(() => nhcSurgeImageUrl({ west: 0, south: 0, east: 1, north: 1 }, 5000, 10), /4096/);
});

test('lists the service bands in order', () => {
    assert.equal(WIND_PROBABILITY_BANDS.length, 11);
    assert.equal(windProbabilityBand(' 50-60% ').minPct, 50);
    assert.equal(windProbabilityBand(50), null);
});
