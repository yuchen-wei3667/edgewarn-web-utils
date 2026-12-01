import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_IDS, modelCatalogItems } from '@edgewarn/web-utils/models';
import { buildCatalogIndex, searchCatalog } from '@edgewarn/web-utils/net';

const items = modelCatalogItems();
const index = buildCatalogIndex(items);
const ids = (q) => searchCatalog(index, q).map((h) => h.item.id);

test('every dataset becomes an item with its fields, provider, extent and archive', () => {
    assert.equal(items.length, MODEL_IDS.length);
    const hrrr = items.find((i) => i.id === 'hrrr');
    assert.equal(hrrr.kind, 'model');
    assert.equal(hrrr.data.datasetId, 'hrrr');
    assert.ok(hrrr.variables.includes('Composite Reflectivity'));
    assert.ok(hrrr.keywords.includes('NOAA'));
    assert.equal(hrrr.start, '2014-07-30');
    const [box] = hrrr.coverage;
    assert.ok(box.west < -120 && box.east > -75 && box.south < 25 && box.north > 50);
});

test('the index finds models by place, variable and time', () => {
    // Alaska: the Alaska HRRR, not the CONUS one.
    const alaska = ids({ text: 'hrrr', at: { lat: 61, lon: -150 } });
    assert.ok(alaska.includes('hrrr-ak') && !alaska.includes('hrrr'));
    // Before the HRRR archive starts.
    assert.ok(!ids({ text: 'hrrr', timeMs: Date.parse('2012-01-01T00:00:00Z') }).includes('hrrr'));
    assert.ok(ids({ variable: 'reflectivity', at: { lat: 35, lon: -97 } }).includes('hrrr'));
    assert.ok(ids({ text: 'ensemble' }).includes('gefs'));
    assert.ok(!ids({ text: 'ensemble' }).includes('hrrr'));
});
