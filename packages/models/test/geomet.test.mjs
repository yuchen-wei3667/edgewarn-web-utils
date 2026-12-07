import test from 'node:test';
import assert from 'node:assert/strict';
import { fromHalf } from '@edgewarn/web-utils/grib2';
import { MODEL_CONFIGS } from '../dist/configs/index.js';
import { componentAlias, componentSource, fieldReducer, getModelField, inputsFor } from '../dist/catalog.js';
import { getDataset } from '../dist/datasets.js';
import { projectionFor } from '../dist/projection/index.js';
import { ModelFetcher } from '../dist/sources/fetcher.js';
import { ModelMissing } from '../dist/sources/errors.js';
import { loadDatasetAdapter } from '../dist/sources/index.js';
import { geometCoverageUrl } from '../dist/sources/geomet.js';
import { validateConfigs } from '../dist/registry/validate.js';
import { geometGrib } from '../../decoders/test/fixtures/models/geomet-grib-builder.mjs';

const INIT_MS = Date.UTC(2026, 11, 6, 12);
const GEM = ['gem-rdps', 'gem-gdps', 'gem-hrdps'];

const fetcherWith = (respond, log = []) => {
    const cache = new Map();
    return new ModelFetcher({
        cache: { get: async (k) => cache.get(k) ?? null, put: (k, b) => { cache.set(k, b); } },
        fetch: async (url, init) => { log.push({ url, init }); return respond(url); },
    });
};

/** A stand-in Open-Meteo reader: one 1 x 1 level per selector holding `value` (float16 bits). */
const omMarker = (value) => ({
    readInputs: async (req) => ({
        grid: req.dataset.grid,
        levels: req.selectors.map(() => ({ level: req.level, factor: req.dataset.factors[req.level], nx: 1, ny: 1, data: new Uint16Array([value]) })),
        reads: [{ url: 'om', start: 0, end: 10 }],
        fetched: 11,
    }),
});
const adapterFor = (model, om = omMarker(0)) => loadDatasetAdapter(getDataset(model), { om: async () => om });

const request = (model, fieldId, extra = {}) => {
    const dataset = getDataset(model);
    const def = getModelField(fieldId);
    return { dataset, model, product: 'mean', def, selectors: inputsFor(def, model), initMs: INIT_MS, minutes: 60, step: 1, level: 2, reducer: fieldReducer(def, model), ...extra };
};

test('the coverage URL names the run and valid time, and asks for fewer cells only when told to', () => {
    const fine = new URL(geometCoverageUrl('RDPS_10km_CAPE', INIT_MS, INIT_MS + 3 * 3_600_000));
    assert.equal(fine.origin + fine.pathname, 'https://geo.weather.gc.ca/geomet');
    assert.equal(fine.searchParams.get('coverageId'), 'RDPS_10km_CAPE');
    assert.equal(fine.searchParams.get('format'), 'application/x-grib2');
    assert.equal(fine.searchParams.get('DIM_REFERENCE_TIME'), '2026-12-06T12:00:00Z');
    assert.equal(fine.searchParams.get('TIME'), '2026-12-06T15:00:00Z');
    assert.equal(fine.searchParams.has('SCALESIZE'), false);
    const coarse = new URL(geometCoverageUrl('RDPS_10km_CAPE', INIT_MS, INIT_MS, { nx: 285, ny: 262 }));
    assert.equal(coarse.searchParams.get('SCALESIZE'), 'long(285),lat(262)');
});

test('every GeoMet input of every GEM model names a coverage GeoMet publishes at every step it is offered', () => {
    const WINDOWS = new Set([1, 3, 6, 12, 24]);
    for (const model of GEM) {
        const dataset = getDataset(model);
        const config = MODEL_CONFIGS.find((c) => c.id === model);
        let routed = 0;
        for (const def of config.fields) for (const sel of inputsFor(def, model)) {
            if (componentSource(dataset, sel).kind !== 'geomet') continue;
            routed++;
            const template = componentAlias(dataset, sel).variable;
            if (!template.includes('{h}')) continue;
            for (const cycle of dataset.cycleHours) {
                const steps = dataset.stepsFor(cycle);
                for (const minutes of dataset.fieldSteps(def.id, cycle) ?? steps) {
                    const at = steps.indexOf(minutes);
                    const hours = sel.windowMinutes ? sel.windowMinutes / 60 : at > 0 ? (minutes - steps[at - 1]) / 60 : 0;
                    assert.ok(WINDOWS.has(hours), `${model} ${def.id} +${minutes / 60} h at ${cycle} UTC: no ${hours} h window`);
                }
            }
        }
        assert.ok(routed > 0, `${model} reads nothing from GeoMet`);
    }
});

test('a timed alias wins over the plain one: HRDPS reads its hourly precipitation from Open-Meteo, its run total from GeoMet', () => {
    const dataset = getDataset('gem-hrdps');
    const [hourly] = inputsFor(getModelField('HRRR_APCP_1H'), 'gem-hrdps');
    const [total] = inputsFor(getModelField('APCP_TOTAL'), 'gem-hrdps');
    assert.equal(componentSource(dataset, hourly).kind, 'om');
    assert.equal(componentSource(dataset, total).kind, 'geomet');
    assert.equal(componentAlias(dataset, total).variable, 'HRDPS.CONTINENTAL_PR');
});

test('validation refuses a geomet source for a whole dataset and a malformed timed key', () => {
    const rdps = MODEL_CONFIGS.find((c) => c.id === 'gem-rdps');
    const broken = { ...rdps, source: { kind: 'geomet' }, idx: { components: { ...rdps.idx.components, 'APCP|surface@hourly': { variable: 'x', level: '' } } } };
    const errors = validateConfigs([broken, ...MODEL_CONFIGS.filter((c) => c.id !== 'gem-rdps')]).join('\n');
    assert.match(errors, /a geomet source serves component aliases/);
    assert.match(errors, /"APCP\|surface@hourly" must look like VARIABLE\|level\[@timing\]/);
});

test('GeoMet inputs are sampled onto the declared grid at the requested level and interleave with Open-Meteo ones', async () => {
    const dataset = getDataset('gem-gdps');
    const level = 2, factor = dataset.factors[level];
    const lnx = Math.ceil(dataset.grid.nx / factor), lny = Math.ceil(dataset.grid.ny / factor);
    // A coarse global lat/lon grid like GeoMet's, holding 250 K plus the latitude so a misplaced row shows.
    const grid = { nx: 600, ny: 301, lat1: -90, lon1: -180, dlat: 0.6, dlon: 0.6 };
    const values = Array.from({ length: grid.nx * grid.ny }, (_, i) => 250 + (grid.lat1 + Math.floor(i / grid.nx) * grid.dlat));
    const log = [];
    const fetcher = fetcherWith(() => new Response(geometGrib({ ...grid, refMs: INIT_MS, values })), log);
    const dpt = getModelField('HRRR_DPT_2M'), tmp = getModelField('HRRR_TMP_2M');
    const selectors = [...inputsFor(tmp, 'gem-gdps'), ...inputsFor(dpt, 'gem-gdps')];
    const adapter = await adapterFor('gem-gdps', omMarker(0x3c00));
    const req = { ...request('gem-gdps', 'HRRR_DPT_2M'), selectors, minutes: 720, step: 12, level };
    const out = await adapter.readInputs(req, { fetcher, check: () => {} });
    assert.equal(out.levels.length, 2);
    assert.equal(fromHalf(out.levels[0].data[0]), 1, 'the Open-Meteo input keeps its place');
    const level2 = out.levels[1];
    assert.deepEqual([level2.level, level2.factor, level2.nx, level2.ny], [level, factor, lnx, lny]);
    assert.equal(log.length, 1);
    assert.equal(new URL(log[0].url).searchParams.get('SCALESIZE'), `long(${lnx}),lat(${lny})`);
    assert.equal(log[0].init.headers, undefined, 'no header, so a browser sends no CORS preflight');
    const proj = projectionFor(dataset.grid);
    for (const [c, r] of [[0, 0], [lnx >> 1, lny >> 1], [lnx - 1, lny - 1], [17, 200]]) {
        const [lat] = proj.inverse(Math.min(c * factor + (factor - 1) / 2, dataset.grid.nx - 1), Math.min(r * factor + (factor - 1) / 2, dataset.grid.ny - 1));
        const expected = 250 + Math.min(90, Math.max(-90, grid.lat1 + Math.round((lat - grid.lat1) / grid.dlat) * grid.dlat)) - 273.15;
        assert.ok(Math.abs(fromHalf(level2.data[r * lnx + c]) - expected) < 0.1, `cell ${c},${r}: ${fromHalf(level2.data[r * lnx + c])} vs ${expected}`);
    }
    assert.deepEqual(out.reads.map((r) => r.url).slice(0, 1), ['om']);
    assert.ok(out.fetched > 11, 'the GeoMet bytes are counted beside the Open-Meteo ones');
    await adapter.readInputs(req, { fetcher, check: () => {} });
    assert.equal(log.length, 1, 'a second read comes from the cache');
});

test('a window selector names its hours in the coverage id', async () => {
    const log = [];
    const msg = geometGrib({ nx: 2, ny: 2, lat1: 0, lon1: 0, dlat: 1, dlon: 1, refMs: INIT_MS, values: [0, 0, 0, 0] });
    const adapter = await adapterFor('gem-rdps');
    await adapter.readInputs(request('gem-rdps', 'APCP_6H', { minutes: 360, step: 6 }), { fetcher: fetcherWith(() => new Response(msg), log), check: () => {} });
    assert.equal(new URL(log[0].url).searchParams.get('coverageId'), 'RDPS_10km_Precip-Accum6h');
});

test('GeoMet\'s refusals, a run it no longer holds and an accumulation at the analysis are missing data, not errors', async () => {
    const adapter = await adapterFor('gem-rdps');
    const read = (respond, fieldId = 'HRRR_DPT_2M', minutes = 60) =>
        adapter.readInputs(request('gem-rdps', fieldId, { minutes, step: minutes / 60 }), { fetcher: fetcherWith(respond), check: () => {} });
    const exception = (code) => () => new Response(`<?xml version='1.0'?><ogc:ServiceExceptionReport><ogc:ServiceException code="${code}" locator="time">x</ogc:ServiceException></ogc:ServiceExceptionReport>`);
    await assert.rejects(read(exception('NoMatch')), ModelMissing);
    await assert.rejects(read(exception('InvalidLayersParameter')), ModelMissing);
    await assert.rejects(read(() => new Response('<html>oops</html>')), (e) => !(e instanceof ModelMissing) && /other than GRIB2/.test(e.message));
    await assert.rejects(read(() => new Response('busy', { status: 503 })), (e) => e.status === 503);
    const older = geometGrib({ nx: 2, ny: 2, lat1: 0, lon1: 0, dlat: 1, dlon: 1, refMs: INIT_MS - 6 * 3_600_000, values: [0, 0, 0, 0] });
    await assert.rejects(read(() => new Response(older)), /no longer holds/);
    await assert.rejects(read(() => { throw new Error('fetched'); }, 'APCP_TOTAL', 0), ModelMissing);
});

test('an Open-Meteo-only field never touches GeoMet, and a dataset without GeoMet aliases gets its own adapter', async () => {
    const log = [];
    const om = omMarker(7);
    const out = await (await adapterFor('gem-rdps', om)).readInputs(request('gem-rdps', 'HRRR_TMP_2M'), { fetcher: fetcherWith(() => new Response(''), log), check: () => {} });
    assert.equal(log.length, 0);
    assert.equal(out.fetched, 11);
    assert.equal(await loadDatasetAdapter(getDataset('gem-hrdps-west'), { om: async () => om }), om);
});
