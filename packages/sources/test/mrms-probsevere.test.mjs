import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateDataSources } from '@edgewarn/web-utils/net';
import {
    PROBSEVERE_SOURCE,
    advectProbSevere,
    fetchProbSevere,
    listProbSevereDay,
    parseProbSevere,
    parseProbSevereKey,
    probSevereDayPrefix,
    probSevereTimeListing,
    probSevereUrl,
} from '@edgewarn/web-utils/mrms';

const fixture = (name) => readFileSync(new URL(`./fixtures/probsevere/${name}`, import.meta.url), 'utf8');
// The day the archive switched to v3, cut to two snapshots on each side and one stray key.
const listing = fixture('list-20250805.xml');
// The three likeliest objects of each snapshot, as the bucket serves them.
const v3 = JSON.parse(fixture('v3-20251130_000041.json'));
const legacy = JSON.parse(fixture('legacy-20240428_000037.json'));

test('parses snapshot keys and rejects ones that disagree with their folder', () => {
    assert.deepEqual(parseProbSevereKey('ProbSevere/20251130/MRMS_PROBSEVERE_20251130_000041.json', 9), {
        key: 'ProbSevere/20251130/MRMS_PROBSEVERE_20251130_000041.json',
        size: 9,
        timeMs: Date.UTC(2025, 10, 30, 0, 0, 41),
    });
    assert.equal(parseProbSevereKey('ProbSevere/20251129/MRMS_PROBSEVERE_20251130_000041.json'), null);
    assert.equal(parseProbSevereKey('ProbSevere/20250231/MRMS_PROBSEVERE_20250231_000041.json'), null);
    assert.equal(parseProbSevereKey('ProbSevere/20251130/README.txt'), null);
    assert.equal(probSevereDayPrefix(new Date(Date.UTC(2025, 7, 5, 22))), 'ProbSevere/20250805/');
    assert.equal(
        probSevereUrl('ProbSevere/20250805/x.json'),
        'https://noaa-mrms-pds.s3.amazonaws.com/ProbSevere/20250805/x.json',
    );
    assert.deepEqual(validateDataSources([PROBSEVERE_SOURCE]), []);
});

test('lists one day through the injected fetch and nothing before the archive', async () => {
    const prefixes = [];
    const fetcher = async (url) => {
        prefixes.push(new URL(url).searchParams.get('prefix'));
        return new Response(listing);
    };
    const frames = await listProbSevereDay(new Date(Date.UTC(2025, 7, 5, 12)), { fetcher });
    assert.deepEqual(prefixes, ['ProbSevere/20250805/']);
    assert.deepEqual(
        frames.map((f) => new Date(f.timeMs).toISOString().slice(11, 19)),
        ['00:00:40', '14:28:36', '20:48:39', '21:18:41'],
    );
    assert.ok(frames.every((f) => f.size > 0));
    assert.deepEqual(await listProbSevereDay(new Date(Date.UTC(2020, 9, 13)), { fetcher }), []);
    assert.equal(prefixes.length, 1);

    const listingApi = probSevereTimeListing({ fetcher });
    assert.equal(listingApi.source, 'probsevere');
});

test('reads v3 objects with their four probabilities', () => {
    const snap = parseProbSevere(v3);
    assert.equal(snap.version, 'v3');
    assert.equal(snap.product, 'ProbSevere 3.0');
    assert.equal(snap.validMs, Date.UTC(2025, 10, 30, 0, 0, 41));
    assert.equal(snap.productionMs, Date.UTC(2025, 10, 30, 0, 1, 51));
    assert.equal(snap.objects.length, 3);
    const top = snap.objects[0];
    assert.equal(top.id, '54765');
    assert.deepEqual([top.probSevere, top.probHail, top.probWind, top.probTor], [54, 20, 31, 4]);
    assert.equal(top.sizeKm2, 209);
    assert.equal(top.meshIn, 0.7);
    assert.deepEqual([top.motionEastMs, top.motionSouthMs], [5.2, 1.5]);
    assert.deepEqual(top.ring[0], top.ring.at(-1));
    // The centre sits near the point ProbSevere reports for the object.
    assert.ok(Math.abs(top.centroid.lat - top.attributes.MLAT) < 0.15);
    assert.ok(Math.abs(top.centroid.lon - top.attributes.MLON) < 0.4);
    assert.equal(top.attributes.ProbTor, 4);
});

test('reads the older single-probability snapshots', () => {
    const snap = parseProbSevere(legacy);
    assert.equal(snap.version, 'legacy');
    assert.equal(snap.objects.length, 2);
    const [a] = snap.objects;
    assert.equal(a.id, '200260');
    assert.equal(a.probSevere, 100);
    assert.equal(a.probHail, null);
    assert.equal(a.probTor, null);
    assert.equal(a.meshIn, 1.88);
    assert.equal(a.attributes.AVG_BEAM_HGT, '6.22 kft / 1.90 km');
    assert.deepEqual(parseProbSevere(null).objects, []);
});

test('moves a ring along its motion', () => {
    const obj = parseProbSevere(v3).objects[2];
    const moved = advectProbSevere(obj, 10);
    // 7.4 m/s east for 10 minutes is 4.44 km.
    const dLonKm = (moved[0][0] - obj.ring[0][0]) * 111.32 * Math.cos((obj.centroid.lat * Math.PI) / 180);
    assert.ok(Math.abs(dLonKm - 4.44) < 0.01, String(dLonKm));
    assert.equal(moved[0][1], obj.ring[0][1]);
    assert.deepEqual(advectProbSevere(obj, 0), obj.ring);
});

test('fetches a snapshot and reports HTTP errors', async () => {
    const snap = await fetchProbSevere('ProbSevere/20251130/MRMS_PROBSEVERE_20251130_000041.json', {
        fetcher: async () => Response.json(v3),
    });
    assert.equal(snap.objects.length, 3);
    await assert.rejects(
        fetchProbSevere('k', { fetcher: async () => new Response('', { status: 404 }) }),
        /HTTP 404/,
    );
});
