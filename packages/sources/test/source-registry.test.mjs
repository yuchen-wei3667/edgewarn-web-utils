import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDataSources, archiveCovers, isCorsReadable } from '@edgewarn/web-utils/net';
import { NEXRAD_SOURCES, NEXRAD_ARCHIVE_URL } from '@edgewarn/web-utils/nexrad/feed';
import { MRMS_SOURCE, MRMS_BUCKET_URL } from '@edgewarn/web-utils/mrms';
import { GOES_SATELLITES, goesSatellitesOn, goesSatelliteFor } from '@edgewarn/web-utils/goes/feed';

const all = [...NEXRAD_SOURCES, MRMS_SOURCE, ...GOES_SATELLITES];

test('radar, MRMS and satellite entries are sound and each carries a CORS check date', () => {
    assert.deepEqual(validateDataSources(all), []);
    for (const e of all) assert.ok(isCorsReadable(e), `${e.id} has a CORS check date`);
    assert.equal(NEXRAD_SOURCES[0].origin, NEXRAD_ARCHIVE_URL);
    assert.equal(MRMS_SOURCE.origin, MRMS_BUCKET_URL);
});

test('the radar archives start where their buckets do', () => {
    const byId = Object.fromEntries(NEXRAD_SOURCES.map((e) => [e.id, e]));
    const case2024 = Date.UTC(2024, 3, 28, 3, 24);
    assert.equal(archiveCovers(byId['nexrad-l2'], case2024), true);
    assert.equal(archiveCovers(byId['nexrad-l3'], case2024), true);
    assert.equal(archiveCovers(byId['nexrad-l3'], Date.UTC(2019, 4, 3)), false);
    assert.equal(archiveCovers(byId['nexrad-l2-chunks'], case2024), false, 'the live ring keeps no history');
    assert.equal(archiveCovers(MRMS_SOURCE, Date.UTC(2020, 9, 13)), false);
});

test('the satellite in each slot follows the operational handovers, not the checkout archives', () => {
    const slot = (s, y, m, d) => goesSatelliteFor(s, Date.UTC(y, m - 1, d, 12))?.tag ?? null;
    assert.equal(slot('east', 2017, 3, 1), 'G16', 'GOES-16 imagery during checkout, before it took East');
    assert.equal(slot('west', 2017, 3, 1), null);
    assert.equal(slot('west', 2018, 12, 1), 'G17');
    assert.equal(slot('west', 2022, 6, 1), 'G17', 'GOES-18 in checkout, GOES-17 still West');
    assert.equal(slot('west', 2023, 1, 4), 'G18');
    assert.equal(slot('east', 2024, 12, 1), 'G16', 'GOES-19 in checkout, GOES-16 still East');
    assert.equal(slot('east', 2025, 4, 7), 'G19');
    assert.equal(slot('east', 2016, 1, 1), null);
    assert.deepEqual(goesSatellitesOn(Date.UTC(2024, 11, 1)).map((s) => s.tag), ['G19', 'G18', 'G16']);
    assert.equal(GOES_SATELLITES.find((s) => s.number === 18).origin, 'https://noaa-goes18.s3.amazonaws.com');
});
