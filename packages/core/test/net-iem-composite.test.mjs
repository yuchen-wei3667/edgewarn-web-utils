import test from 'node:test';
import assert from 'node:assert/strict';
import {
    IEM_COMPOSITE_SOURCE,
    iemCompositeGrid,
    iemCompositeLatestUrl,
    iemCompositeTime,
    iemCompositeUrl,
    iemCompositeValue,
    iemWorldFileUrl,
    parseWorldFile,
    validateDataSources,
} from '@edgewarn/web-utils/net';

test('builds archive, newest and world-file URLs on five-minute times', () => {
    const t = Date.UTC(2024, 3, 28, 3, 7, 59);
    assert.equal(iemCompositeTime(t), Date.UTC(2024, 3, 28, 3, 5));
    assert.equal(
        iemCompositeUrl('n0q', t),
        'https://mesonet.agron.iastate.edu/archive/data/2024/04/28/GIS/uscomp/n0q_202404280305.png',
    );
    assert.equal(iemCompositeUrl('n0r', Date.UTC(1995, 0, 1), '/api/iem'), '/api/iem/archive/data/1995/01/01/GIS/uscomp/n0r_199501010000.png');
    assert.throws(() => iemCompositeUrl('n0q', Date.UTC(2010, 10, 13, 16, 20)), /No n0q mosaic before/);
    assert.throws(() => iemCompositeUrl('eet', t), /Unknown IEM mosaic/);
    assert.equal(iemCompositeLatestUrl('n0q'), 'https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.png');
    assert.equal(iemCompositeLatestUrl('n0r', '/api/iem', 9), '/api/iem/data/gis/images/4326/USCOMP/n0r_9.png');
    assert.throws(() => iemCompositeLatestUrl('n0q', undefined, 10), /ten newest/);
    assert.equal(iemWorldFileUrl('/a/n0q_202404280305.png'), '/a/n0q_202404280305.wld');
});

test('maps palette indices to dBZ, index 0 to missing', () => {
    assert.equal(iemCompositeValue('n0q', 0), null);
    assert.equal(iemCompositeValue('n0q', 1), -32);
    assert.equal(iemCompositeValue('n0q', 65), 0);
    assert.equal(iemCompositeValue('n0q', 255), 95);
    assert.equal(iemCompositeValue('n0r', 7), 0);
    assert.equal(iemCompositeValue('n0r', 21), 70);
    assert.equal(iemCompositeValue('n0r', 256), null);
});

test('reads a world file into edges, and gives each mosaic its stated grid', () => {
    const grid = parseWorldFile('0.005\n0\n0\n-0.005\n-125.9975\n49.9975\n', 12200, 5400);
    assert.deepEqual(
        Object.fromEntries(Object.entries(grid).map(([k, v]) => [k, Math.round(v * 1e6) / 1e6])),
        { west: -126, north: 50, east: -65, south: 23, stepDeg: 0.005, width: 12200, height: 5400 },
    );
    assert.throws(() => parseWorldFile('0.005 0.1 0 -0.005 -126 50', 1, 1), /rotated/);
    assert.throws(() => parseWorldFile('x', 1, 1), /Not a world file/);
    const before = iemCompositeGrid('n0q', Date.UTC(2014, 0, 1));
    assert.deepEqual([before.width, before.height, before.east, before.south], [12000, 5200, -66, 24]);
    assert.deepEqual(iemCompositeGrid('n0q', Date.UTC(2024, 0, 1)).south, 23);
    assert.equal(iemCompositeGrid('n0r', 0).stepDeg, 0.01);
});

test('the mosaic is a valid registry entry, not yet checked for CORS', () => {
    assert.deepEqual(validateDataSources([IEM_COMPOSITE_SOURCE], Date.UTC(2026, 11, 2)), []);
    assert.equal(IEM_COMPOSITE_SOURCE.corsVerifiedOn, null);
});
