/**
 * Region-based velocity dealiasing of one PPI sweep (after the approach of Py-ART's dealias_region_based).
 *
 * 1. A uniform wind is fitted to the folded velocities and subtracted, so that what follows sees few folds.
 * 2. Gates are segmented into regions of similar folded velocity, which are merged along their boundaries by
 *    majority vote on the integer fold (`regions.ts`).
 * 3. Each merged group is only known up to a common fold. The group covering the most azimuths takes the fold
 *    nearest the fitted wind; every other group is placed against the groups already placed.
 */
import { merge, segment } from './regions.ts';
import { foldedWind, WindField } from './reference.ts';
import type { Reference } from './reference.ts';

export interface SweepInput {
    rows: number;
    gates: number;
    /** rows * gates velocities in m/s, NaN = missing. Rows in azimuth order. */
    velocity: Float32Array;
    /** Nyquist velocity of each row in m/s. */
    nyquist: Float32Array;
    /** Whether the last row neighbours the first (a full 360° sweep). */
    wrap: boolean;
    /** Row azimuths in degrees; enables the fitted background wind. Without them the wind is taken as calm. */
    azimuths?: Float32Array;
}

export interface DealiasResult {
    /** rows * gates dealiased velocities in m/s, NaN where the input is missing. */
    velocity: Float32Array;
    /** Folds applied to each gate: velocity = input + 2 · folds · Vn. */
    folds: Int8Array;
    regions: number;
    /** Groups of regions connected to each other. */
    groups: number;
}

/** Groups at least this large are placed one at a time. */
const LARGE_GROUP_GATES = 2000;
/** Rings of reference bins searched when placing a group. */
const GROUP_REACH = 12;

export function dealiasSweep(input: SweepInput): DealiasResult {
    check(input);
    const { rows, gates, velocity, nyquist } = input;
    const n = rows * gates;

    // Work on departures from the fitted wind, folded again: most of the sweep then sits in one interval, far from
    // a fold. `out` holds them until each gate's fold is known.
    const background = foldedWind(input);
    const out = new Float32Array(n);
    for (let r = 0; r < rows; r++) {
        const span = 2 * nyquist[r],
            wind = background[r];
        for (let i = r * gates; i < (r + 1) * gates; i++) {
            const d = velocity[i] - wind;
            out[i] = d - span * Math.round(d / span);
        }
    }
    const departure: SweepInput = { ...input, velocity: out };
    const segments = segment(departure);
    const { label, count: regions } = segments;
    const { fold, groupOf } = merge(departure, segments);

    const size = new Int32Array(regions);
    for (let i = 0; i < n; i++) if (label[i] >= 0) size[groupOf[label[i]]]++;
    const groups = size.reduce((count, s) => count + (s ? 1 : 0), 0);
    const centre = new Int32Array(regions);
    placeGroups(departure, label, groupOf, size, centre, (i) => {
        const l = label[i];
        return out[i] + 2 * (fold[l] + centre[groupOf[l]]) * nyquist[(i / gates) | 0];
    });

    const folds = new Int8Array(n);
    for (let r = 0; r < rows; r++) {
        const span = 2 * nyquist[r],
            wind = background[r];
        for (let i = r * gates; i < (r + 1) * gates; i++) {
            const l = label[i];
            if (l < 0) continue;
            const refolded = Math.round((out[i] + wind - velocity[i]) / span);
            folds[i] = refolded + fold[l] + centre[groupOf[l]];
            out[i] = velocity[i] + folds[i] * span;
        }
    }
    return { velocity: out, folds, regions, groups };
}

/** The gates of each group, in gate order. */
function gatesByGroup(label: Int32Array, groupOf: Int32Array, size: Int32Array) {
    const end = new Int32Array(size.length);
    let total = 0;
    for (let g = 0; g < size.length; g++) end[g] = total += size[g];
    const next = Int32Array.from(end, (e, g) => e - size[g]);
    const list = new Int32Array(total);
    for (let i = 0; i < label.length; i++) if (label[i] >= 0) list[next[groupOf[label[i]]]++] = i;
    return (g: number) => list.subarray(end[g] - size[g], end[g]);
}

/**
 * Place the anchor (the large group covering the most azimuths) at zero mean departure from the fitted wind, then
 * the other large groups one at a time by size, then all small groups together, each against the wind of the groups
 * already placed. Updates `centre` in place.
 */
function placeGroups(
    input: SweepInput,
    label: Int32Array,
    groupOf: Int32Array,
    size: Int32Array,
    centre: Int32Array,
    unfolded: Reference,
) {
    const { gates, nyquist } = input;
    const gatesOf = gatesByGroup(label, groupOf, size);
    // Largest first; equal sizes in the order their first gates appear.
    const large = Array.from(size.keys())
        .filter((g) => size[g] >= LARGE_GROUP_GATES)
        .sort((a, b) => size[b] - size[a] || gatesOf(a)[0] - gatesOf(b)[0]);
    const rowsCovered = (g: number) => {
        let count = 0,
            last = -1;
        for (const i of gatesOf(g)) {
            const r = (i / gates) | 0;
            if (r !== last) {
                count++;
                last = r;
            }
        }
        return count;
    };
    const covered = large.map(rowsCovered);
    const anchor = covered.indexOf(Math.max(...covered));
    if (anchor > 0) large.unshift(...large.splice(anchor, 1));

    const wind = new WindField(input);
    const placed = new Uint8Array(size.length);
    const accept = (g: number) => {
        placed[g] = 1;
        for (const i of gatesOf(g)) wind.add(i, unfolded(i));
    };
    // Gates close to placed echo count most: the wind there says little about gates far from it.
    const align = (g: number, { wind, distance }: ReturnType<WindField['reference']>) => {
        let diff = 0,
            refVn = 0;
        for (const i of gatesOf(g)) {
            const weight = 1 / (1 + distance(i));
            diff += weight * (wind(i) - unfolded(i));
            refVn += weight * nyquist[(i / gates) | 0];
        }
        centre[g] += Math.round(diff / (2 * refVn));
    };
    for (const g of large) {
        align(g, wind.reference(GROUP_REACH));
        accept(g);
    }
    const reference = wind.reference(GROUP_REACH);
    for (let g = 0; g < size.length; g++) if (size[g] && !placed[g]) align(g, reference);
}

function check({ rows, gates, velocity, nyquist, azimuths }: SweepInput) {
    if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(gates) || rows < 0 || gates < 0)
        throw new RangeError('Invalid sweep dimensions');
    if (velocity.length !== rows * gates) throw new RangeError('velocity must hold rows * gates values');
    if (nyquist.length !== rows) throw new RangeError('nyquist must hold one value per row');
    if (!nyquist.every((v) => v > 0 && Number.isFinite(v)))
        throw new RangeError('Nyquist velocities must be positive and finite');
    if (azimuths && azimuths.length !== rows) throw new RangeError('azimuths must hold one value per row');
}
