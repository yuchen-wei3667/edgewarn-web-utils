import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    NDFD_ELEMENTS,
    indexNdfdBundle,
    listNdfdIssuances,
    ndfdDayPrefix,
    ndfdHeader,
    ndfdMessageAt,
    ndfdTimeListing,
    parseNdfdKey,
    scanNdfdBundle,
} from '@edgewarn/web-utils/models';
import { readGrib2Grid } from '@edgewarn/web-utils/grib2';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ndfd');
const bundle = (name) => new Uint8Array(readFileSync(path.join(DIR, `${name}.bin`)));
const temp = bundle('YETZ98_KWBN_202611302347');
const maxt = bundle('YGTZ98_KWBN_202611302346');
const pop12 = bundle('YDTZ98_KWBN_202611302346');
const at = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);

test('bundle keys name the element, region, part and issue time', () => {
    const i = parseNdfdKey('wmo/temp/2026/11/30/YEUZ98_KWBN_202611302347');
    assert.deepEqual(
        { element: i.element, region: i.region, part: i.part, header: i.header, issuedMs: i.issuedMs },
        { element: 'temp', region: 'conus', part: '98', header: 'YEUZ98', issuedMs: at(2026, 11, 30, 23, 47) },
    );
    assert.equal(i.url, 'https://noaa-ndfd-pds.s3.amazonaws.com/wmo/temp/2026/11/30/YEUZ98_KWBN_202611302347');
    assert.equal(parseNdfdKey('wmo/temp/2026/11/30/YEYZ98_KWBN_202611302347'), null, 'unknown region');
    assert.equal(parseNdfdKey('wmo/maxt/2026/11/30/YEUZ98_KWBN_202611302347'), null, 'header of another element');
    assert.equal(parseNdfdKey('wmo/temp/2026/11/29/YEUZ98_KWBN_202611302347'), null, 'day folder and time disagree');
    assert.equal(ndfdHeader('pop12', 'alaska', '97'), 'YDRZ97');
    assert.equal(ndfdDayPrefix('wgust', 'conus', '98', new Date(at(2024, 4, 1))), 'wmo/wgust/2024/04/01/YWUZ98_KWBN_');
});

test('a day of issuances is listed from the bucket and becomes a time listing', async () => {
    const xml = readFileSync(path.join(DIR, 'list-temp-conus.xml'), 'utf8');
    const asked = [];
    const fetcher = async (url) => {
        asked.push(url);
        return new Response(xml);
    };
    const list = await listNdfdIssuances('temp', 'conus', '98', new Date(at(2026, 11, 30)), { fetcher });
    assert.match(asked[0], /prefix=wmo%2Ftemp%2F2026%2F11%2F30%2FYEUZ98_KWBN_/);
    assert.deepEqual(list.map((i) => new Date(i.issuedMs).toISOString().slice(11, 16)), ['23:16', '23:47']);
    assert.ok(list.every((i) => i.size > 40_000_000));
    const frames = await ndfdTimeListing('temp', 'conus', '98', { fetcher }).list({ startMs: at(2026, 11, 30, 23, 30), endMs: at(2026, 11, 30, 23, 59) });
    assert.deepEqual(frames.map((f) => f.id), ['wmo/temp/2026/11/30/YEUZ98_KWBN_202611302347']);
});

test('a bundle indexes to one GRIB2 message per valid time behind its bulletin header', () => {
    const messages = indexNdfdBundle(temp);
    assert.equal(messages.length, 24);
    const [first] = messages;
    assert.equal(first.bulletin, 'YETB03');
    assert.deepEqual([first.discipline, first.category, first.number], [...NDFD_ELEMENTS.temp.parameter]);
    assert.equal(first.refMs, at(2026, 12, 1));
    assert.equal(first.validStartMs, at(2026, 12, 1, 3));
    assert.equal(messages.at(-1).validEndMs, at(2026, 12, 4));
    const msg = temp.subarray(first.start, first.end);
    assert.equal(new TextDecoder().decode(msg.subarray(0, 4)), 'GRIB');
    assert.equal(new TextDecoder().decode(msg.subarray(msg.length - 4)), '7777');
    const grid = readGrib2Grid(msg);
    assert.equal(grid.projection, 'mercator');
    assert.deepEqual([grid.nx, grid.ny, grid.dx], [193, 193, 2500]);
});

test('highs and chances carry their windows, and a chance carries its threshold', () => {
    const highs = indexNdfdBundle(maxt);
    assert.deepEqual([highs[0].template, highs[0].number], [8, 4]);
    assert.ok(highs.every((m) => m.validEndMs > m.validStartMs));
    const pops = indexNdfdBundle(pop12);
    assert.equal(pops[0].template, 9);
    assert.equal(pops[0].validEndMs - pops[0].validStartMs, 12 * 3_600_000);
    assert.equal(pops[0].threshold, 0.254, 'measurable precipitation is 0.01 inch');
});

test('scanning with range reads finds the same messages as reading the whole bundle', async () => {
    const reads = [];
    const read = async (start, end) => {
        reads.push(end - start);
        return temp.subarray(start, end);
    };
    const scanned = await scanNdfdBundle(read, temp.length, { headBytes: 64 });
    assert.deepEqual(scanned, indexNdfdBundle(temp));
    assert.ok(reads.every((n) => n <= 64 * 16), 'heads only, never a whole message');
    await assert.rejects(scanNdfdBundle(read, temp.length - 10), /truncated/);
});

test('a clock time picks the instant at or before it, or the window that holds it', () => {
    const temps = indexNdfdBundle(temp);
    // Guam's grids are 3-hourly.
    assert.equal(ndfdMessageAt(temps, at(2026, 12, 1, 4, 30)).validEndMs, at(2026, 12, 1, 3));
    assert.equal(ndfdMessageAt(temps, at(2026, 12, 1, 2)), null, 'before the first grid');
    assert.equal(ndfdMessageAt(temps, at(2026, 12, 5)), null, 'long after the last grid');
    const pops = indexNdfdBundle(pop12);
    const p = ndfdMessageAt(pops, at(2026, 12, 1, 18));
    assert.ok(p.validStartMs <= at(2026, 12, 1, 18) && at(2026, 12, 1, 18) < p.validEndMs);
});
