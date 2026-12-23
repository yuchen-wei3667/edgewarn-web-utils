import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExpr } from '../dist/compare/expr/parse.js';
import { checkExpr } from '../dist/compare/expr/check.js';
import { evaluate, evaluateAsync } from '../dist/compare/expr/vm.js';
import { absDiffSpec, blendSpec, diffSpec, percentDiffSpec, runDeltaSpec, zscoreSpec } from '../dist/compare/presets.js';
import { blendFromPercent, describeSpec } from '../dist/compare/describe.js';
import { checkComparison } from '../dist/compare/fieldMeta.js';

const run = (expr, a = 0, b = 0) => evaluate(parseExpr(expr), { a: Float32Array.of(a), b: Float32Array.of(b) }, 1);
const value = (expr, a, b) => run(expr, a, b).data[0];
const near = (actual, expected, msg) => assert.ok(Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(expected)), `${msg}: ${actual} vs ${expected}`);

test('every formula operator and function gives its mathematical value', () => {
    const cases = {
        'a + b': 1, 'a - b': 5, 'a * b': -6, 'a / b': -1.5, 'a ^ 2': 9, '-a': -3,
        'a < b': 0, 'a <= 3': 1, 'a > b': 1, 'a >= 3': 1, 'a == 3': 1, 'a != 3': 0,
        'a > 0 && b > 0': 0, 'a > 0 || b > 0': 1, '!(a > 0)': 0,
        'abs(b)': 2, 'sqrt(a + 1)': 2, 'exp(1)': 2.718281828, 'ln(e)': 1, 'log10(1000)': 3,
        'min(a, b, 7)': -2, 'max(a, b, 7)': 7, 'clamp(a, 0, 2)': 2, 'clamp(b, 0, 2)': 0, 'clamp(1, 0, 2)': 1,
        'round(2.5)': 3, 'floor(b - 0.5)': -3, 'ceil(b - 0.5)': -2, 'sign(b)': -1, 'sign(0)': 0,
        'sin(pi / 2)': 1, 'cos(pi)': -1, 'tan(pi / 4)': 1, 'atan2(1, -1)': 2.35619449, 'deg(pi)': 180, 'rad(180)': 3.14159265,
        'where(a > b, 10, 20)': 10, 'where(a < b, 10, 20)': 20, 'wavg(a, 1, b, 3)': -0.75,
    };
    for (const [expr, want] of Object.entries(cases)) near(value(expr, 3, -2), want, expr);
});

test('undefined results are missing, never a number', () => {
    for (const expr of ['a / 0', 'sqrt(-1)', 'ln(0)', '(-8) ^ 0.5', 'wavg(a, 0, b, 0)', 'wavg(a, -1, b, -1)', '65505 * 1'])
        assert.ok(Number.isNaN(value(expr, 1, 1)), expr);
    assert.equal(value('65504 * 1'), 65504, 'the largest half float still fits');
    assert.equal(run('exp(50)').overflow, 1);
    for (const missing of [NaN, Infinity]) {
        assert.ok(Number.isNaN(value('a + b', missing, 1)));
        assert.equal(value('valid(a)', missing), 0);
        assert.ok(Number.isNaN(value('where(a > 0, 1, 2)', missing)), 'an unknown condition picks neither side');
        assert.equal(value('wavg(a, 1, b, 1)', missing, 4), 4, 'a blend goes on without it');
    }
});

test('evaluateAsync equals evaluate across its batch edges', async () => {
    const size = 65536 + 5;
    const a = Float32Array.from({ length: size }, (_, i) => i % 97);
    let checks = 0;
    const { data, overflow } = await evaluateAsync(parseExpr('a * 2'), { a }, size, () => checks++);
    assert.equal(overflow, 0);
    for (const i of [0, 65535, 65536, size - 1]) assert.equal(data[i], (i % 97) * 2, `cell ${i}`);
    assert.ok(checks >= 2, 'a cancel can land between batches');
    await assert.rejects(evaluateAsync(parseExpr('a'), { a }, size, () => { throw new Error('cancelled'); }), /cancelled/);
});

test('unit rules', () => {
    const units = [{ id: 'a', units: 'm' }, { id: 'b', units: 's' }];
    const check = (expr) => checkExpr(expr, units);
    for (const [expr, want] of [['a / b', 'custom'], ['a * 2', 'm'], ['2 * a', 'm'], ['a / a', ''], ['sqrt(a)', 'custom'], ['a > 1 * a', ''], ['where(b > b, a, a)', 'm']])
        assert.equal(check(expr).units, want, expr);
    for (const expr of ['a + b', 'exp(a)', 'where(a, a, a)', 'a && b', 'wavg(a, b, a, 1)', '(a > a) + 1', 'atan2(a, b)', 'min(a, b)', 'c + a'])
        assert.throws(() => check(expr), expr);
    assert.deepEqual(check('a * 2').refs, ['a']);
    assert.throws(() => checkExpr('a', [units[0]]), /two to four/);
    assert.throws(() => checkExpr('a', [units[0], units[0]]), /unique/);
});

const a = { id: 'a', model: 'hrrr', fieldId: 'HRRR_TMP_2M', product: 'mean', run: { kind: 'latest' } };
const b = { ...a, id: 'b', model: 'nam' };
const c = { ...a, id: 'c' };

test('a preset is recognised from its expression alone', () => {
    const kinds = [[diffSpec([a, b]), 'diff'], [absDiffSpec([a, b]), 'absdiff'], [percentDiffSpec([a, b]), 'percent'], [zscoreSpec([a, b, c]), 'zscore']];
    for (const [spec, kind] of kinds) assert.equal(describeSpec(spec).kind, kind);
    const delta = describeSpec(runDeltaSpec(a, 12));
    assert.deepEqual([delta.kind, delta.offsetHours], ['run', 12]);
    assert.equal(describeSpec({ ...diffSpec([a, b]), expr: 'b - a' }).kind, 'formula', 'the other way round is no preset');
});

test('blend weights come back as shares of one', () => {
    for (const renormalize of [true, false]) {
        const d = describeSpec(blendFromPercent([a, b, c], [50, 30, 20], renormalize));
        assert.equal(d.kind, 'blend');
        assert.equal(d.renormalize, renormalize);
        d.weights.forEach((w, i) => near(w, [0.5, 0.3, 0.2][i], `weight ${i}`));
    }
    assert.deepEqual(describeSpec(blendSpec([a, b], [1, 3])).weights, [0.25, 0.75]);
    assert.deepEqual(describeSpec(blendFromPercent([a, b], [0, 0], true)).weights, [0.5, 0.5], 'all zero means equal');
});

test('near misses of a blend are formulas', () => {
    const spec = diffSpec([a, b]);
    for (const expr of ['wavg(a,1)', 'wavg(b,1,a,1)', 'wavg(a,b,b,a)', 'a * 1 + b * x', 'a * 0.5 + a * 0.5', 'a'])
        assert.equal(describeSpec({ ...spec, expr }).kind, 'formula', expr);
});

test('checkComparison names the operand it refuses', () => {
    assert.equal(checkComparison(diffSpec([a, b])).checked.valueKind, 'delta');
    assert.equal(checkComparison({ ...diffSpec([a, b]), reference: 'b' }).reference, 'nam');
    assert.throws(() => checkComparison(diffSpec([a, { ...b, fieldId: 'nope' }])), /Operand B: nope/);
    assert.throws(() => checkComparison(diffSpec([a, { ...b, model: 'hafs-a' }])), /Operand B/, 'a storm-following grid');
});
