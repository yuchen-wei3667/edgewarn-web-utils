/** Policy: every threshold, from thresholds.ts (section J), checked and rounded once. */
import { f16round } from './f16.ts';
import { fnv1a32 } from './prng.ts';
import { THRESHOLDS, type ThresholdValues } from './thresholds.ts';
import { HAZARDS } from './types.ts';

declare const validated: unique symbol;
export type Policy = Readonly<ThresholdValues> & { readonly [validated]: true };

/** Thresholds compared against a stored field, in that field's stored unit; rounded to float16 once. */
const FIELD_THRESHOLDS = [
    'coreDbz',
    'refl10L1Dbz',
    'refl10L2Dbz',
    'handoffDbz',
    'meshHailMm',
    'hailMeshMinMm',
    'rotationAzShear',
    'rainHeavyMmH',
    'rainLightMaxMmH',
    'basinRainClearMmH',
    'qpeFfgL1',
    'qpeFfgL2',
    'qpeFfgL3',
    'ffgFreezeRatio',
    'musL2',
    'musL4Ffw',
    'musL4Ari',
] as const satisfies readonly (keyof ThresholdValues)[];

/** Values the engines implement one way only. */
const FIXED: Partial<Record<keyof ThresholdValues, unknown>> = {
    searchRadiusKm: 'formula',
    prng: 'xoshiro128**',
    pSiteCombine: 'max',
    etaRule: 'medianOfCovering',
    fieldPathEta: null,
    qpeFfgSpatial: 'maxOverBasin',
    ffgFreezeRelease: 'clearAndHold',
    ciLift: 'lfcBelowPblTop',
    unknownRule: 'maxKnownElseUnknown',
};

const INTEGER = [
    'nRealizations',
    'upgradeCycles',
    'minTrackScans',
    'trackFitScans',
    'musClearRuns',
    'gaugeClearFallingObs',
    'rainFrames',
] as const;
const ZERO_OK = new Set(['hailMeshMinMm', 'ciGateMlcape', 'sigma0Km']);
const SIGNED = new Set(['ciBtCrossC']);

/**
 * Starts from THRESHOLDS, applies overrides, then checks ranges and order
 * (p1 < p2 <= 1; rings 6 < 10 < 15 < 25 mi), and rounds every threshold
 * on a stored field with f16round(). Throws, listing every failure.
 */
export function validatePolicy(overrides: Partial<ThresholdValues> = {}): Policy {
    const values: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(THRESHOLDS)) values[key] = entry.v;
    const errors: string[] = [];
    for (const [key, value] of Object.entries(overrides)) {
        if (!(key in THRESHOLDS)) errors.push(`unknown threshold ${key}`);
        else values[key] = value;
    }
    const v = values as ThresholdValues;

    for (const [key, def] of Object.entries(THRESHOLDS)) {
        const value = values[key];
        if (typeof def.v === 'number') {
            if (typeof value !== 'number' || !Number.isFinite(value))
                errors.push(`${key} must be a finite number`);
            else if (SIGNED.has(key)) continue;
            else if (value < 0 || (value === 0 && !ZERO_OK.has(key)))
                errors.push(`${key} must be ${ZERO_OK.has(key) ? '≥ 0' : '> 0'}`);
        }
    }
    for (const [key, fixed] of Object.entries(FIXED))
        if (values[key] !== fixed)
            errors.push(`${key} must be ${JSON.stringify(fixed)} (the only one implemented)`);
    for (const key of INTEGER) if (!Number.isInteger(v[key])) errors.push(`${key} must be an integer`);

    const order = (names: (keyof ThresholdValues)[], strict = true) => {
        for (let i = 1; i < names.length; i++) {
            const a = v[names[i - 1]] as number;
            const b = v[names[i]] as number;
            if (strict ? !(a < b) : !(a <= b))
                errors.push(`${names[i - 1]} must be ${strict ? '<' : '≤'} ${names[i]}`);
        }
    };
    order(['p1', 'p2']);
    if (!(v.p2 <= 1)) errors.push('p2 must be ≤ 1');
    for (const key of ['torL4PHit', 'pSevereGust'] as const)
        if (!(v[key] <= 1)) errors.push(`${key} must be ≤ 1`);
    order(['ringShelterMi', 'ringL3Mi', 'ringL2Mi', 'ringL1OuterMi']);
    order(['refl10L1Dbz', 'refl10L2Dbz']);
    order(['rainLightMaxMmH', 'rainHeavyMmH']);
    order(['qpeFfgL1', 'qpeFfgL2', 'qpeFfgL3']);
    order(['musL2', 'musL4Ffw', 'musL4Ari']);
    order(['urgencyImmediateMin', 'torL4EtaMin', 'l3EtaMaxMin', 'l1l2EtaMaxMin', 'horizonMin'], false);
    order(['probsevereHorizonMin', 'horizonMin'], false);
    order(['nuisanceEtaMin', 'probsevereHorizonMin'], false);
    order(['sigmaVFloorMs', 'sigmaVPriorMs'], false);
    order(['minTrackScans', 'trackFitScans'], false);
    if (v.maxCycleGapS < v.cycleMin * 60) errors.push('maxCycleGapS must be ≥ one cycle');

    const windows = v.qpeFfgWindowsH as readonly unknown[];
    if (!Array.isArray(windows) || windows.length === 0 || windows.some((w) => w !== 1 && w !== 3 && w !== 6))
        errors.push('qpeFfgWindowsH must be a non-empty subset of [1, 3, 6]');
    const tie = v.tieOrder as readonly unknown[];
    if (!Array.isArray(tie) || tie.length !== HAZARDS.length || HAZARDS.some((h) => !tie.includes(h)))
        errors.push(`tieOrder must list each of ${HAZARDS.join(', ')} once`);
    for (const key of ['sptLiquidCodes', 'qpeFfgMask', 'floorL1', 'floorL2', 'floorL3', 'floorL4'] as const)
        if (!Array.isArray(v[key])) errors.push(`${key} must be an array`);
    if (typeof v.polygonEdgeInside !== 'boolean') errors.push('polygonEdgeInside must be a boolean');

    if (errors.length) throw new Error(`invalid policy:\n- ${errors.join('\n- ')}`);
    for (const key of FIELD_THRESHOLDS) values[key] = f16round(values[key] as number);
    return Object.freeze(values) as Policy;
}

/** FNV-1a 32 of the policy values, hex; goes into every Stage 6 record. */
export function policyHash(policy: Policy): string {
    const keys = Object.keys(policy).sort();
    return fnv1a32(JSON.stringify(keys.map((k) => [k, (policy as Record<string, unknown>)[k]])))
        .toString(16)
        .padStart(8, '0');
}
