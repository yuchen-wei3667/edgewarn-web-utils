import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findIdxEntry, getModelField, inputsFor } from '../dist/catalog.js';
import { getDataset } from '../dist/datasets.js';
import { parseIdx } from '@edgewarn/web-utils/grib2';
import { modelFileUrl } from '../dist/listing.js';
import { cycleInitsOnDay, modelArchiveCovers, snapRunStep } from '../dist/archive.js';
import { groupModels } from '../dist/modelGroups.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'urma');
const entries = parseIdx(readFileSync(path.join(DIR, 'urma2p5.t12z.2dvaranl_ndfd.grb2_wexp.idx'), 'utf8'));
const urma = getDataset('urma');
const at = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);

test('a URMA hour is one analysis object with no forecast steps', () => {
    assert.equal(
        modelFileUrl(urma, at(2026, 11, 30, 12), 'anl', 0),
        'https://noaa-urma-pds.s3.amazonaws.com/urma2p5.20261130/urma2p5.t12z.2dvaranl_ndfd.grb2_wexp',
    );
    assert.deepEqual(urma.stepsFor(12), [0]);
    assert.equal(cycleInitsOnDay(urma, at(2026, 11, 30)).length, 24);
});

test('every URMA field reads the analysis message of its hour', () => {
    for (const def of ['HRRR_TMP_2M', 'HRRR_DPT_2M', 'NBM_WIND_10M', 'NBM_GUST_10M', 'HRRR_VIS', 'NBM_CEIL', 'HRRR_TCDC']) {
        for (const sel of inputsFor(getModelField(def), 'urma')) {
            const e = findIdxEntry(entries, sel, 0, urma);
            assert.ok(e, `${def}: ${sel.variable}:${sel.level}`);
            assert.equal(e.forecast, 'anl');
        }
    }
});

test('URMA is indexed from 17 Apr 2024 and sits in its own Analysis group', () => {
    assert.equal(modelArchiveCovers(urma, at(2024, 4, 16, 12)), false);
    assert.equal(modelArchiveCovers(urma, at(2024, 4, 17, 12)), true);
    assert.deepEqual(groupModels(['urma', 'hrrr']).map((g) => g.id), ['convection-allowing', 'analysis']);
});

test('a clock time snaps to the analysis of the hour at or before it', () => {
    const runs = [at(2026, 11, 30, 11), at(2026, 11, 30, 12)].map((initMs) => ({ initMs, maxSteps: 0, published: 1 }));
    const snap = snapRunStep(urma, runs, at(2026, 11, 30, 12, 40));
    assert.equal(snap.run.initMs, at(2026, 11, 30, 12));
    assert.equal(snap.minutes, 0);
    assert.equal(snap.offsetMs, -40 * 60_000);
    assert.equal(snapRunStep(urma, runs, at(2026, 11, 30, 14, 5)), null, 'two hours on, no analysis is close enough');
});
