import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findIdxEntry, getModelField, inputsFor } from '../dist/catalog.js';
import { getDataset } from '../dist/datasets.js';
import { parseIdx } from '@edgewarn/web-utils/grib2';
import { modelFileUrl } from '../dist/listing.js';
import { cycleInitsBetween, modelArchiveCovers, modelArchiveEndMs } from '../dist/archive.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'nam');
const idx = (step) => parseIdx(readFileSync(path.join(DIR, `nam.t12z.awphys${String(step).padStart(2, '0')}.tm00.grib2.idx`), 'utf8'));
const nam = getDataset('nam');
const at = (y, mo, d, h = 0) => Date.UTC(y, mo - 1, d, h);
const find = (fieldId, step) => inputsFor(getModelField(fieldId), 'nam').map((sel) => findIdxEntry(idx(step), sel, step * 60, nam));

test('NAM object URLs name the 12 km CONUS file with a two-digit forecast hour', () => {
    assert.equal(
        modelFileUrl(nam, at(2026, 11, 2, 12), 'pgrb', 6),
        'https://noaa-nam-pds.s3.amazonaws.com/nam.20261102/nam.t12z.awphys06.tm00.grib2',
    );
    assert.equal(modelFileUrl(nam, at(2026, 11, 2, 0), 'pgrb', 84).endsWith('nam.t00z.awphys84.tm00.grib2'), true);
});

test('a NAM run is hourly to 36 h and every 3 hours to 84 h: 37 + 16 steps', () => {
    const steps = nam.stepsFor(12);
    assert.equal(steps.length, 53);
    assert.equal(steps[36], 36 * 60);
    assert.equal(steps[37], 39 * 60);
    assert.equal(steps.at(-1), 84 * 60);
    assert.deepEqual(nam.cycleHours, [0, 6, 12, 18]);
});

test('the NAM archive runs from 16 Sep 2021 to its last run on 3 Nov 2026', () => {
    assert.equal(modelArchiveEndMs(nam), at(2026, 11, 4));
    assert.equal(modelArchiveCovers(nam, at(2021, 9, 15, 18)), false);
    assert.equal(modelArchiveCovers(nam, at(2026, 11, 3, 6)), true);
    assert.equal(modelArchiveCovers(nam, at(2026, 11, 4, 0)), false);
    assert.deepEqual(cycleInitsBetween(nam, at(2026, 11, 3), at(2026, 11, 5)), [0, 6, 12, 18].map((h) => at(2026, 11, 3, h)));
    assert.equal(modelArchiveEndMs(getDataset('hrrr')), null);
});

test('NAM sea-level pressure reads the Eta reduction, and cloud and reflectivity read the long level name', () => {
    const [mslp] = find('HRRR_MSLP', 6);
    assert.equal(mslp?.variable, 'MSLET');
    for (const id of ['HRRR_TCDC', 'HRRR_REFC', 'HRRR_PWAT']) assert.ok(find(id, 6).every(Boolean), id);
});

test('a NAM run total exists through 12 h only; later files restart their buckets', () => {
    assert.deepEqual(nam.fieldSteps('APCP_TOTAL', 12).at(-1), 12 * 60);
    assert.ok(find('APCP_TOTAL', 6).every(Boolean));
    assert.ok(!find('APCP_TOTAL', 36).every(Boolean), 'f36 holds 24-36 and 33-36, not 0-36');
});
