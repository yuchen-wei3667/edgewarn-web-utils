import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readGrib2Grid } from '@edgewarn/web-utils/grib2';
import { validateDataSources } from '@edgewarn/web-utils/net';
import {
    HREF_SOURCE,
    fetchHrefField,
    fetchHrefInventory,
    fetchHrefMessage,
    findHrefMessage,
    hrefFileUrl,
    hrefIdxUrl,
    hrefRunsOf,
    listHrefRuns,
    parseHrefDays,
    parseHrefFiles,
} from '@edgewarn/web-utils/models';

// Directory pages in the Apache index style NOMADS serves, and a two-message file built from a
// one-message GRIB2 fixture with a wgrib2-style index whose second line carries a probability column.
const ROOT = `<html><body><h1>Index of /pub/data/nccf/com/href/prod</h1><pre>
<a href="../">Parent Directory</a>
<a href="href.20261129/">href.20261129/</a>   29-Nov-2026 21:10    -
<a href="href.20261130/">href.20261130/</a>   30-Nov-2026 21:10    -
<a href="href.20261201/">href.20261201/</a>   01-Dec-2026 15:10    -
</pre></body></html>`;
const DAY = `<pre><a href="../">Parent Directory</a>
<a href="href.t00z.conus.mean.f01.grib2">href.t00z.conus.mean.f01.grib2</a>
<a href="href.t00z.conus.mean.f01.grib2.idx">href.t00z.conus.mean.f01.grib2.idx</a>
<a href="href.t00z.conus.prob.f02.grib2">href.t00z.conus.prob.f02.grib2</a>
<a href="href.t00z.conus.prob.f01.grib2">href.t00z.conus.prob.f01.grib2</a>
<a href="href.t00z.conus.prob.f01.grib2.idx">href.t00z.conus.prob.f01.grib2.idx</a>
<a href="href.t12z.ak.pmmn.f03.grib2">href.t12z.ak.pmmn.f03.grib2</a>
<a href="href.t00z.conus.ffri.f01.grib2">href.t00z.conus.ffri.f01.grib2</a>
<a href="README.txt">README.txt</a>
</pre>`;
const message = new Uint8Array(
    readFileSync(new URL('../../decoders/test/fixtures/models/t12z-f01-crain.grib2', import.meta.url)),
);
const file = new Uint8Array(message.length * 2);
file.set(message, 0);
file.set(message, message.length);
const IDX = `1:0:d=2026120100:CRAIN:surface:1 hour fcst:
2:${message.length}:d=2026120100:REFC:entire atmosphere (considered as a single layer):1 hour fcst:prob >40:prob fcst 0/10:
`;
const key = { date: '20261201', cycle: 0, domain: 'conus', product: 'prob', step: 1 };

test('builds file and index URLs and refuses bad keys', () => {
    assert.equal(
        hrefFileUrl(key),
        'https://nomads.ncep.noaa.gov/pub/data/nccf/com/href/prod/href.20261201/ensprod/href.t00z.conus.prob.f01.grib2',
    );
    assert.equal(
        hrefIdxUrl({ ...key, product: 'pmmn', step: 36 }, '/api/nomads/pub/data/nccf/com/href/prod'),
        '/api/nomads/pub/data/nccf/com/href/prod/href.20261201/ensprod/href.t00z.conus.pmmn.f36.grib2.idx',
    );
    assert.throws(() => hrefFileUrl({ ...key, step: 49 }), /forecast hour/);
    assert.throws(() => hrefFileUrl({ ...key, domain: 'eu' }), /domain/);
    assert.throws(() => hrefFileUrl({ ...key, date: '2026-12-01' }), /run day/);
});

test('reads run days and product files from the directory pages', () => {
    assert.deepEqual(parseHrefDays(ROOT), ['20261129', '20261130', '20261201']);
    const files = parseHrefFiles(DAY, '20261201');
    assert.deepEqual(files.map((f) => [f.name, f.hasIdx]), [
        ['href.t00z.conus.mean.f01.grib2', true],
        ['href.t00z.conus.prob.f01.grib2', true],
        ['href.t00z.conus.prob.f02.grib2', false],
        ['href.t12z.ak.pmmn.f03.grib2', false],
    ]);
    const runs = hrefRunsOf(files);
    assert.deepEqual(runs.map((r) => [r.cycle, r.domain]), [[0, 'conus'], [12, 'ak']]);
    assert.deepEqual(runs[0].steps, { mean: [1], prob: [1, 2] });
    assert.equal(runs[1].initMs, Date.UTC(2026, 11, 1, 12));
});

const server = (seen = []) => async (url, init = {}) => {
    const u = String(url);
    seen.push([u, new Headers(init.headers).get('Range')]);
    if (u.endsWith('/prod/')) return new Response(ROOT);
    if (u.endsWith('href.20261201/ensprod/')) return new Response(DAY);
    if (u.endsWith('/ensprod/')) return new Response('', { status: 404 });
    if (u.endsWith('prob.f01.grib2.idx')) return new Response(IDX);
    if (u.endsWith('prob.f01.grib2')) {
        const m = /bytes=(\d+)-(\d*)/.exec(new Headers(init.headers).get('Range') ?? '');
        if (!m) return new Response(file);
        const end = m[2] ? +m[2] + 1 : file.length;
        return new Response(file.slice(+m[1], end), { status: 206 });
    }
    return new Response('', { status: 404 });
};

test('lists the newest days runs for a domain', async () => {
    const runs = await listHrefRuns({ fetcher: server(), domain: 'conus' });
    assert.deepEqual(runs.map((r) => `${r.date}${r.cycle}`), ['202612010']);
});

test('finds a message by variable, level and threshold and reads it by range', async () => {
    const seen = [];
    const opts = { fetcher: server(seen) };
    const inventory = await fetchHrefInventory(key, opts);
    assert.equal(inventory.length, 2);
    const refc = findHrefMessage(inventory, {
        variable: 'REFC',
        level: 'entire atmosphere (considered as a single layer)',
        threshold: 'prob >40',
    });
    assert.equal(refc.start, message.length);
    assert.equal(findHrefMessage(inventory, { variable: 'REFC', level: 'entire atmosphere (considered as a single layer)' }), null);
    assert.equal(findHrefMessage(inventory, { variable: 'CRAIN', level: 'surface', forecast: '1 hour fcst' }).start, 0);
    const bytes = await fetchHrefMessage(key, refc, opts);
    assert.deepEqual(bytes, message);
    assert.equal(seen.at(-1)[1], `bytes=${message.length}-`);
    const whole = await fetchHrefMessage(key, refc, { fetcher: async () => new Response(file) });
    assert.deepEqual(whole, message, 'a server that ignores Range still yields the one message');
    assert.equal(await fetchHrefInventory({ ...key, step: 2 }, opts), null);
});

test('decodes a matched field on the grid its message carries', async () => {
    const field = await fetchHrefField(key, { variable: 'CRAIN', level: 'surface' }, { fetcher: server() });
    const grid = readGrib2Grid(message);
    assert.equal(field.grid.nx, grid.nx);
    assert.equal(field.data.length, grid.nx * grid.ny);
    assert.equal(await fetchHrefField(key, { variable: 'APCP', level: 'surface' }, { fetcher: server() }), null);
});

test('registers HREF as a live-only model source read through a proxy', () => {
    assert.deepEqual(validateDataSources([HREF_SOURCE]), []);
    assert.equal(HREF_SOURCE.kind, 'model');
    assert.equal(HREF_SOURCE.corsVerifiedOn, null);
});
