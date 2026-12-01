import test from 'node:test';
import assert from 'node:assert/strict';
import { streamlines } from '@edgewarn/web-utils/models';

const box = { west: -105, south: 30, east: -90, north: 40 };
const KM = 111.32;
const km = (a, b) =>
    Math.hypot(
        (a.lat - b.lat) * KM,
        (a.lon - b.lon) * KM * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180),
    );

test('a uniform westerly gives straight, evenly spaced lines across the box', () => {
    const lines = streamlines(() => ({ u: 20, v: 0 }), box, { separationKm: 100 });
    // 10 degrees of latitude at 100 km apart.
    assert.equal(lines.length, 11);
    for (const line of lines) {
        const lats = line.points.map((p) => p.lat);
        assert.ok(Math.max(...lats) - Math.min(...lats) < 1e-9, 'stays on its latitude');
        assert.ok(line.points.at(-1).lon > line.points[0].lon, 'runs with the flow');
        assert.ok(
            line.points[0].lon - box.west < 0.3 && box.east - line.points.at(-1).lon < 0.3,
            'spans the box',
        );
        assert.ok(line.speeds.every((s) => s === 20));
    }
    const spacing = lines.slice(1).map((l, k) => (l.points[0].lat - lines[k].points[0].lat) * KM);
    assert.ok(
        spacing.every((d) => Math.abs(d - 100) < 1),
        spacing.join(),
    );
});

test('lines keep their distance in a vortex and close loops end', () => {
    const centre = { lat: 35, lon: -97.5 };
    // Solid-body rotation, counter-clockwise.
    const wind = (lat, lon) => {
        const x = (lon - centre.lon) * KM * Math.cos((lat * Math.PI) / 180);
        const y = (lat - centre.lat) * KM;
        return { u: -y / 20, v: x / 20 };
    };
    const lines = streamlines(wind, box, { separationKm: 80 });
    assert.ok(lines.length > 5);
    // No two lines come closer than the stop distance (40 km), checked on a sample of points.
    for (let a = 0; a < lines.length; a++)
        for (let b = a + 1; b < lines.length; b++)
            for (const p of lines[a].points.filter((_, k) => k % 4 === 0))
                for (const q of lines[b].points.filter((_, k) => k % 4 === 0))
                    assert.ok(km(p, q) > 39, `${a} ${b}`);
    // A circle around the centre closes instead of winding forever.
    const ring = lines.find((l) => km(l.points[0], centre) > 100 && km(l.points[0], centre) < 450);
    // A full turn at this radius is well under the 800 points two directions could take.
    assert.ok(ring.points.length < 400);
    const r0 = km(ring.points[0], centre);
    // The field is solid-body rotation only on the flat approximation, so the loop is nearly, not exactly, round.
    assert.ok(
        ring.points.every((p) => Math.abs(km(p, centre) - r0) < 0.06 * r0),
        'follows its circle',
    );
    assert.ok(km(ring.points[0], ring.points.at(-1)) < 80, 'ends where it began');
});

test('missing and calm wind end lines; bad options throw', () => {
    // Wind only over the western half.
    const lines = streamlines((lat, lon) => (lon < -97.5 ? { u: 10, v: 5 } : null), box, {
        separationKm: 120,
    });
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => l.points.every((p) => p.lon < -97.5)));
    assert.deepEqual(
        streamlines(() => ({ u: 0, v: 0 }), box),
        [],
    );
    assert.equal(streamlines(() => ({ u: 20, v: 0 }), box, { separationKm: 50, maxLines: 3 }).length, 3);
    assert.throws(() => streamlines(() => null, box, { separationKm: 0 }), /positive/);
    assert.throws(() => streamlines(() => null, { ...box, east: -110 }), /Empty/);
});
