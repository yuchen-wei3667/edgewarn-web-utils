import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildCatalogIndex,
    catalogItemFromSource,
    catalogTokens,
    CLIMATE_SOURCES,
    searchCatalog,
} from '@edgewarn/web-utils/net';

const conus = { west: -125, south: 24, east: -66, north: 50 };
const items = [
    {
        id: 'nexrad-l2',
        label: 'NEXRAD Level II',
        kind: 'radar',
        variables: ['Reflectivity', 'Radial Velocity', 'Correlation Coefficient'],
        keywords: ['NOAA', 'WSR-88D'],
        coverage: [conus],
        start: '1991-06-05',
    },
    {
        id: 'mrms',
        label: 'MRMS',
        kind: 'mrms',
        variables: ['Composite Reflectivity', 'MESH', 'Precipitation Rate', 'QPE 01H'],
        coverage: [{ west: -130, south: 20, east: -60, north: 55 }],
        start: '2020-10-14',
    },
    {
        id: 'goes-18',
        label: 'GOES-18 ABI',
        kind: 'satellite',
        variables: ['Visible', 'Infrared', 'Water Vapor'],
        coverage: [
            { west: 150, south: -60, east: 180, north: 60 },
            { west: -180, south: -60, east: -100, north: 60 },
        ],
        start: '2022-07-28',
    },
    {
        id: 'chunks',
        label: 'NEXRAD live chunks',
        kind: 'radar',
        variables: ['Reflectivity'],
        coverage: [conus],
        history: false,
    },
    {
        id: 'old',
        label: 'Retired temperature analysis',
        kind: 'model',
        variables: ['2 m Temperature', '2 m Dewpoint'],
        start: '2000-01-01',
        end: '2010-12-31',
    },
];
const index = buildCatalogIndex(items);
const ids = (q) => searchCatalog(index, q).map((h) => h.item.id);
const NOW = Date.parse('2026-12-01T12:00:00Z');

test('words come out lower case, accents and punctuation gone', () => {
    assert.deepEqual(catalogTokens('Géopotential 500-mb, 2 m T'), [
        'geopotential',
        '500',
        'mb',
        '2',
        'm',
        't',
    ]);
});

test('text matches words, prefixes and synonyms, label first', () => {
    assert.deepEqual(ids({ text: 'nexrad' }), ['nexrad-l2', 'chunks']);
    assert.deepEqual(ids({ text: 'refl' }), ['nexrad-l2', 'mrms', 'chunks']);
    // dbz is a synonym of reflectivity; radar is too, and names two items' kind.
    assert.deepEqual(ids({ text: 'dbz' }), ['nexrad-l2', 'mrms', 'chunks']);
    assert.deepEqual(ids({ text: 'qpe' }), ['mrms']);
    assert.deepEqual(ids({ text: 'temp' }), ['old']);
    // Every word must match.
    assert.deepEqual(ids({ text: 'nexrad velocity' }), ['nexrad-l2']);
    assert.deepEqual(ids({ text: 'nothing here' }), []);
    const hit = searchCatalog(index, { text: 'reflectivity' }).find((h) => h.item.id === 'mrms');
    assert.deepEqual(hit.matchedVariables, ['Composite Reflectivity']);
    // A label match outranks a variable match.
    const [first] = searchCatalog(index, { text: 'goes' });
    assert.equal(first.item.id, 'goes-18');
});

test('filters by kind and variable', () => {
    assert.deepEqual(ids({ kinds: ['radar'] }), ['nexrad-l2', 'chunks']);
    assert.deepEqual(ids({ variable: 'mesh' }), ['mrms']);
    assert.deepEqual(ids({ variable: '2 m dew' }), ['old']);
    const [h] = searchCatalog(index, { variable: 'water vapor' });
    assert.deepEqual(h.matchedVariables, ['Water Vapor']);
    assert.deepEqual(ids({ variable: 'water vapor', kinds: ['radar'] }), []);
});

test('filters by place and box, across the antimeridian too', () => {
    // GOES-18's disc stops at 100°W; an item with no coverage counts everywhere.
    assert.deepEqual(ids({ at: { lat: 35, lon: -97 } }), ['nexrad-l2', 'mrms', 'chunks', 'old']);
    assert.deepEqual(ids({ at: { lat: 21, lon: -158 } }), ['goes-18', 'old']);
    assert.deepEqual(ids({ at: { lat: 0, lon: 175 }, kinds: ['satellite'] }), ['goes-18']);
    assert.deepEqual(ids({ within: { west: 170, south: 10, east: -170, north: 20 } }), ['goes-18', 'old']);
    assert.deepEqual(ids({ within: { west: -70, south: 45, east: -50, north: 60 } }), [
        'nexrad-l2',
        'mrms',
        'chunks',
        'old',
    ]);
});

test('filters by archive time; live-only items match only recent times', () => {
    assert.deepEqual(ids({ timeMs: Date.parse('2015-05-20T00:00:00Z'), nowMs: NOW }), ['nexrad-l2']);
    assert.deepEqual(ids({ timeMs: Date.parse('2010-12-31T23:00:00Z'), nowMs: NOW }), ['nexrad-l2', 'old']);
    assert.deepEqual(ids({ timeMs: Date.parse('2011-01-01T00:00:00Z'), nowMs: NOW }), ['nexrad-l2']);
    assert.deepEqual(ids({ timeMs: NOW - 3_600_000, nowMs: NOW, kinds: ['radar'] }), ['nexrad-l2', 'chunks']);
    assert.equal(searchCatalog(index, { limit: 2 }).length, 2);
});

test('a registry entry becomes an item that carries it back', () => {
    const entry = CLIMATE_SOURCES[0];
    const item = catalogItemFromSource(entry, { variables: ['Daily Maximum Temperature'] });
    assert.equal(item.id, entry.id);
    assert.equal(item.kind, 'climate');
    assert.equal(item.data, entry);
    assert.equal(item.coverage, null);
    const [hit] = searchCatalog(buildCatalogIndex([item]), { text: 'climatology temp' });
    assert.equal(hit.item.data, entry);
});
