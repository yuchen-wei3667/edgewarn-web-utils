import test from 'node:test';
import assert from 'node:assert/strict';
import {
    mapValueToRgba,
    palColorAt,
    palTableValue,
    palToColormap,
    parsePal,
} from '@edgewarn/web-utils/colormap';

// Written for these tests in the GRLevelX layout: gradients, a two-colour gradient, a solid band and alpha.
const reflectivity = `; Reflectivity test table
Product: BR
Units: DBZ
Step: 10

Color: 5 0 0 0          ; fades from black at 5
Color: 20 0 255 0 0 128 0
Color: 35 255 255 0
SolidColor: 50 255 0 0
Color4: 65 255 0 255 200
Color: 75 255 255 255
RF: 119 0 125
Pattern: 1 2 3
`;

const velocity = `Product: BV
Units: KTS
Scale: 1.943844
Offset: 0
Step: 10
Color: -60 0 0 255
SolidColor: -5 128 128 128
Color: 5 255 0 0
Color: 60 255 255 0
`;

test('reads the keys, entries and range-folded colour', () => {
    const t = parsePal(reflectivity);
    assert.equal(t.product, 'BR');
    assert.equal(t.units, 'DBZ');
    assert.equal(t.step, 10);
    assert.equal(t.scale, 1);
    assert.equal(t.entries.length, 6);
    assert.deepEqual(t.entries[1], {
        value: 20,
        color: [0, 255, 0, 255],
        endColor: [0, 128, 0, 255],
        solid: false,
    });
    assert.deepEqual(t.entries[3], { value: 50, color: [255, 0, 0, 255], endColor: null, solid: true });
    assert.deepEqual(t.entries[4].color, [255, 0, 255, 200]);
    assert.deepEqual(t.rangeFolded, [119, 0, 125, 255]);
    assert.deepEqual(t.extra, { pattern: '1 2 3' });
    assert.throws(() => parsePal('Product: X\nUnits: Y\n'), /no Color/);
});

test('colours: transparent below, gradients, a two-colour gradient, a solid band, the top held', () => {
    const t = parsePal(reflectivity);
    assert.equal(palColorAt(t, 4.9), null);
    assert.deepEqual(palColorAt(t, 5), [0, 0, 0, 255]);
    assert.deepEqual(palColorAt(t, 12.5), [0, 128, 0, 255]);
    // 20 to 35 runs from the line's own two colours, then jumps to yellow at 35.
    assert.deepEqual(palColorAt(t, 27.5), [0, 192, 0, 255]);
    assert.deepEqual(palColorAt(t, 34.99).slice(0, 3), [0, 128, 0]);
    assert.deepEqual(palColorAt(t, 35), [255, 255, 0, 255]);
    assert.deepEqual(palColorAt(t, 42.5), [255, 128, 0, 255]);
    assert.deepEqual(palColorAt(t, 50), [255, 0, 0, 255]);
    assert.deepEqual(palColorAt(t, 64.9), [255, 0, 0, 255]);
    assert.deepEqual(palColorAt(t, 70), [255, 128, 255, 228]);
    assert.deepEqual(palColorAt(t, 90), [255, 255, 255, 255]);
    assert.equal(palColorAt(t, NaN), null);
});

test('as a colormap, it colours like the table', () => {
    const t = parsePal(reflectivity);
    const cm = palToColormap(t);
    assert.equal(cm.name, 'BR');
    assert.equal(cm.units, 'DBZ');
    assert.equal(cm.interpolate, true);
    for (let v = -10; v <= 90; v += 0.37) {
        const want = palColorAt(t, v) ?? [0, 0, 0, 0];
        const got = mapValueToRgba(v, cm, cm.range);
        if (want[3] === 0) assert.equal(got[3], 0, `alpha at ${v}`);
        else
            for (let c = 0; c < 4; c++) assert.ok(Math.abs(got[c] - want[c]) <= 1, `${v}: ${got} vs ${want}`);
    }
});

test('Scale converts data units to the table units', () => {
    const t = parsePal(velocity);
    assert.ok(Math.abs(palTableValue(t, 10) - 19.43844) < 1e-9);
    // 10 m/s is 19.4 kt: past the red at 5 kt, toward yellow at 60 kt.
    const kt = palTableValue(t, 10);
    const want = palColorAt(t, kt);
    const cm = palToColormap(t);
    const got = mapValueToRgba(10, cm, cm.range);
    for (let c = 0; c < 4; c++) assert.ok(Math.abs(got[c] - want[c]) <= 1);
    // The solid grey band from -5 to 5 kt.
    assert.deepEqual(mapValueToRgba(0, cm, cm.range), [128, 128, 128, 255]);
    // Thresholds in table units when asked.
    assert.equal(palToColormap(t, { dataUnits: false }).thresholds.at(-1).value, 60);
    assert.ok(Math.abs(cm.thresholds.at(-1).value - 60 / 1.943844) < 1e-9);
});
