import test from 'node:test';
import assert from 'node:assert/strict';
import {
    STATION_PLOT_SLOTS,
    barbGeometry,
    barbSymbol,
    codedPressure,
    presentWeatherCode,
    stationPlotModel,
    thinStationPlots,
    visibilityText,
} from '@edgewarn/web-utils/met/plot';

const ob = {
    station: 'KOKC',
    tempC: 25,
    dewpointC: 18.3,
    windDirDeg: 190,
    windSpeedKt: 23,
    gustKt: 34,
    visibilityM: 4828,
    skyCover: 'BKN',
    mslpHpa: 1008.66,
    weather: '-TSRA BR',
};

test('the station model places each value in its slot', () => {
    const m = stationPlotModel(ob, { stationId: true });
    const text = Object.fromEntries(m.texts.map((t) => [t.field, [t.slot, t.text]]));
    assert.deepEqual(text, {
        temperature: ['upperLeft', '77'],
        dewpoint: ['lowerLeft', '65'],
        pressure: ['upperRight', '087'],
        visibility: ['farLeft', '3'],
        gust: ['lowerRight', 'G34'],
        station: ['below', 'KOKC'],
    });
    assert.equal(m.skyOktas, 6);
    assert.equal(m.weatherCode, 95);
    assert.equal(m.wind.dirDeg, 190);
    assert.deepEqual(m.wind.symbol, { knots: 25, pennants: 0, full: 2, half: true, calm: false });
    for (const t of m.texts) assert.ok(t.slot in STATION_PLOT_SLOTS);
});

test('Celsius, missing values, calm, and the visibility cut-off', () => {
    const m = stationPlotModel(
        {
            ...ob,
            tempC: -3.6,
            dewpointC: null,
            mslpHpa: null,
            windSpeedKt: 0,
            windDirDeg: null,
            gustKt: null,
            visibilityM: 16093,
            skyCover: null,
            weather: null,
        },
        { tempUnit: 'C' },
    );
    assert.deepEqual(
        m.texts.map((t) => [t.field, t.text]),
        [['temperature', '-4']],
    );
    assert.equal(m.wind, 'calm');
    assert.equal(m.skyOktas, null);
    assert.equal(m.weatherCode, null);
    assert.equal(stationPlotModel({ ...ob, windSpeedKt: null }).wind, null);
    // A speed with no direction (variable) has nothing to point.
    assert.equal(stationPlotModel({ ...ob, windDirDeg: null }).wind, null);
    assert.equal(stationPlotModel({ ...ob, skyCover: 'VV' }).skyOktas, 9);
    assert.equal(stationPlotModel({ ...ob, skyCover: 'CLR' }).skyOktas, 0);
    assert.ok(!stationPlotModel(ob, { gust: false }).texts.some((t) => t.field === 'gust'));
});

test('coded pressure keeps the last three digits of tenths', () => {
    assert.equal(codedPressure(1013.2), '132');
    assert.equal(codedPressure(998.7), '987');
    assert.equal(codedPressure(1000.04), '000');
    assert.equal(codedPressure(1020.0), '200');
});

test('visibility reads as a METAR would write it', () => {
    const mi = (x) => x * 1609.344;
    assert.equal(visibilityText(mi(0.25)), '1/4');
    assert.equal(visibilityText(mi(0.5)), '1/2');
    assert.equal(visibilityText(mi(0.74)), '3/4');
    assert.equal(visibilityText(mi(0.97)), '1');
    assert.equal(visibilityText(mi(1.5)), '1 1/2');
    assert.equal(visibilityText(mi(2.25)), '2 1/4');
    assert.equal(visibilityText(mi(2)), '2');
    assert.equal(visibilityText(mi(7)), '7');
    assert.equal(visibilityText(0), '0');
});

test('present weather maps to WMO codes, the most significant group winning', () => {
    const cases = {
        '-RA': 61,
        RA: 63,
        '+RA': 65,
        '-SN': 71,
        '+SN': 75,
        '-DZ': 51,
        '-FZRA': 66,
        FZRA: 67,
        FZDZ: 57,
        '-SHRA': 80,
        '+SHRA': 82,
        SHSN: 86,
        '-SHRASN': 83,
        RASN: 69,
        PL: 79,
        TS: 17,
        VCTS: 17,
        VCSH: 16,
        TSRA: 95,
        '+TSRA': 97,
        TSGR: 96,
        '+TSGR': 99,
        BR: 10,
        FG: 45,
        FZFG: 49,
        BCFG: 41,
        MIFG: 11,
        HZ: 5,
        FU: 4,
        BLSN: 38,
        '+BLSN': 39,
        DRSN: 36,
        SQ: 18,
        FC: 19,
        '+FC': 19,
        '-RA BR': 61,
        'BR -TSRA': 95,
        'HZ FU': 5,
    };
    for (const [wx, code] of Object.entries(cases)) assert.equal(presentWeatherCode(wx), code, wx);
    assert.equal(presentWeatherCode(''), null);
    assert.equal(presentWeatherCode(null), null);
    assert.equal(presentWeatherCode('NOTWX'), null);
});

const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

test('a barb points into the wind with its barbs on the low-pressure side', () => {
    // A west wind: the staff runs west from the circle, barbs to the north (up, negative y).
    const g = barbGeometry(270, barbSymbol(65 / 1.943844), {
        radius: 5,
        length: 30,
        featherLength: 10,
        spacing: 4,
    });
    const [x0, y0, x1, y1] = g.staff;
    assert.ok(close(x0, -5) && close(y0, 0) && close(x1, -35) && close(y1, 0));
    assert.equal(g.pennants.length, 1);
    assert.equal(g.feathers.length, 2); // one full, one half
    assert.ok(g.pennants[0][1][1] < -9, 'pennant to the north');
    for (const [, , fx, fy] of g.feathers) assert.ok(fy < 0 && fx < 0, 'barbs lean north and outward');
    // The half barb is half as long as the full one.
    const len = ([a, b, c, d]) => Math.hypot(c - a, d - b);
    assert.ok(close(len(g.feathers[1]) * 2, len(g.feathers[0])));

    const south = barbGeometry(270, barbSymbol(10 / 1.943844), { southern: true });
    assert.ok(south.feathers[0][3] > 0, 'southern hemisphere barbs to the south');

    // A north wind: staff straight up.
    const n = barbGeometry(0, barbSymbol(10 / 1.943844), { radius: 6, length: 30 });
    assert.ok(close(n.staff[0], 0) && close(n.staff[1], -6) && close(n.staff[3], -36));
    assert.ok(n.feathers[0][2] > 0, 'barbs to the east of a north wind');

    // A lone half barb is set in from the tip.
    const h = barbGeometry(0, barbSymbol(5 / 1.943844), { radius: 6, length: 30, spacing: 5 });
    assert.equal(h.feathers.length, 1);
    assert.ok(close(h.feathers[0][1], -31));
});

test('thinning keeps the highest priority plot of each clash, in input order', () => {
    const placements = [
        { x: 0, y: 0 },
        { x: 30, y: 5, priority: 2 },
        { x: 90, y: 0 },
        { x: 0, y: 30 },
        { x: 10, y: 10 },
        { x: NaN, y: 0 },
    ];
    // 50 wide, 25 tall: 0 and 1 clash (1 wins); 3 is far enough down; 4 clashes with 0 and 1.
    assert.deepEqual(thinStationPlots(placements, 50, 25), [1, 2, 3]);
    assert.deepEqual(thinStationPlots(placements, 5), [0, 1, 2, 3, 4]);
    // Equal priorities: first come, first kept.
    assert.deepEqual(
        thinStationPlots(
            [
                { x: 0, y: 0 },
                { x: 1, y: 1 },
            ],
            10,
        ),
        [0],
    );
    assert.throws(() => thinStationPlots(placements, 0), /positive/);
});
