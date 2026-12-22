/** The reference wind used to place echoes that merging cannot connect. */
import type { SweepInput } from './sweep.ts';

/** Gate index (row * gates + gate) to a value. */
export type Reference = (i: number) => number;

const BIN_ROWS = 8;
const BIN_GATES = 40;
const MIN_BIN_COUNT = 10;

/** Candidate wind components: multiples of the step up to this many steps either way, in m/s. */
const WIND_STEP = 3;
const WIND_STEPS = 20;
/** Gates of one bin that count in full; a larger bin weighs no more, so one big echo does not decide the wind. */
const BIN_WEIGHT_CAP = 50;

/**
 * The uniform wind (u, v) that best explains the folded velocities, as a radial velocity per row. Folding leaves
 * exp(iπv/Vn) unchanged, so the fit needs no fold decided beforehand: each candidate wind scores the real part of
 * the observed phases against its own, and the highest score wins. Zero everywhere without azimuths.
 */
export function foldedWind({ rows, gates, velocity, nyquist, azimuths }: SweepInput): Float64Array {
    if (!azimuths) return new Float64Array(rows);
    const bands = Math.ceil(gates / BIN_GATES);
    const side = 2 * WIND_STEPS + 1;
    const score = new Float64Array(side * side);
    const re = new Float64Array(bands),
        im = new Float64Array(bands),
        count = new Int32Array(bands);
    const cosY = new Float64Array(side),
        sinY = new Float64Array(side);
    for (let first = 0; first < rows; first += BIN_ROWS) {
        const end = Math.min(rows, first + BIN_ROWS);
        re.fill(0);
        im.fill(0);
        count.fill(0);
        for (let r = first; r < end; r++) {
            const phase = Math.PI / nyquist[r];
            for (let g = 0, i = r * gates; g < gates; g++, i++) {
                const v = velocity[i];
                if (v !== v) continue;
                const b = (g / BIN_GATES) | 0;
                re[b] += Math.cos(phase * v);
                im[b] += Math.sin(phase * v);
                count[b]++;
            }
        }
        // All range bins at this azimuth see the same candidate velocities, so their phases add up first.
        let p = 0,
            q = 0;
        for (let b = 0; b < bands; b++) {
            if (count[b] < MIN_BIN_COUNT) continue;
            const weight = Math.min(1, BIN_WEIGHT_CAP / count[b]);
            p += re[b] * weight;
            q += im[b] * weight;
        }
        const middle = (first + end - 1) >> 1,
            azimuth = (azimuths[middle] * Math.PI) / 180,
            step = (Math.PI / nyquist[middle]) * WIND_STEP,
            stepX = step * Math.sin(azimuth),
            stepY = step * Math.cos(azimuth);
        for (let y = 0; y < side; y++) {
            cosY[y] = Math.cos(stepY * (y - WIND_STEPS));
            sinY[y] = Math.sin(stepY * (y - WIND_STEPS));
        }
        // p·cos(X + Y) + q·sin(X + Y), with the X part taken out of the inner loop.
        for (let x = 0; x < side; x++) {
            const c = Math.cos(stepX * (x - WIND_STEPS)),
                s = Math.sin(stepX * (x - WIND_STEPS));
            const along = p * c + q * s,
                across = q * c - p * s;
            for (let y = 0; y < side; y++) score[x * side + y] += along * cosY[y] + across * sinY[y];
        }
    }
    let best = 0;
    for (let c = 1; c < score.length; c++) if (score[c] > score[best]) best = c;
    const u = (((best / side) | 0) - WIND_STEPS) * WIND_STEP,
        v = ((best % side) - WIND_STEPS) * WIND_STEP;
    return Float64Array.from(
        azimuths,
        (a) => u * Math.sin((a * Math.PI) / 180) + v * Math.cos((a * Math.PI) / 180),
    );
}

/**
 * A wind field built up from accepted gates, as departures from the fitted wind. Gates are added once; `reference`
 * can be taken again as more arrive.
 *
 * It holds the mean in coarse polar bins (8 rows × 40 gates): a gate takes the nearest ring of bins, up to `reach`
 * away, that holds a bin with at least 10 gates, and otherwise 0, the fitted wind itself.
 */
export class WindField {
    private readonly gates: number;
    private readonly binRows: number;
    private readonly binGates: number;
    private readonly wrap: boolean;
    private readonly sum: Float64Array;
    private readonly count: Int32Array;

    constructor({ rows, gates, wrap }: SweepInput) {
        this.gates = gates;
        this.wrap = wrap;
        this.binRows = Math.ceil(rows / BIN_ROWS);
        this.binGates = Math.ceil(gates / BIN_GATES);
        this.sum = new Float64Array(this.binRows * this.binGates);
        this.count = new Int32Array(this.binRows * this.binGates);
    }

    add(i: number, v: number) {
        const r = (i / this.gates) | 0,
            g = i - r * this.gates;
        const b = ((r / BIN_ROWS) | 0) * this.binGates + ((g / BIN_GATES) | 0);
        this.sum[b] += v;
        this.count[b]++;
    }

    /** The reference as of now, and how many rings away each gate's comes from. Valid until the next `add`. */
    reference(reach: number): { wind: Reference; distance: Reference } {
        const { gates, binGates } = this;
        // Every gate of a bin gets the same local mean, so search once per bin.
        const local = new Float64Array(this.sum.length);
        const rings = new Int32Array(this.sum.length).fill(-1);
        const binOf = (i: number) => {
            const r = (i / gates) | 0,
                g = i - r * gates;
            const br = (r / BIN_ROWS) | 0,
                bg = (g / BIN_GATES) | 0,
                b = br * binGates + bg;
            if (rings[b] < 0) [local[b], rings[b]] = this.localMean(br, bg, reach);
            return b;
        };
        return { wind: (i) => local[binOf(i)], distance: (i) => rings[binOf(i)] };
    }

    /** Mean and distance of the nearest filled ring of bins, or 0 just past `reach` when there is none within it. */
    private localMean(br: number, bg: number, reach: number): [number, number] {
        const { binRows, binGates, wrap, sum, count } = this;
        for (let ring = 0; ring <= reach; ring++) {
            let s = 0,
                c = 0;
            for (let dr = -ring; dr <= ring; dr++) {
                // Inner rows of a ring only contribute its two side bins.
                const step = Math.abs(dr) === ring ? 1 : 2 * ring;
                for (let dg = -ring; dg <= ring; dg += step) {
                    let r = br + dr;
                    if (r < 0 || r >= binRows) {
                        if (!wrap) continue;
                        r = ((r % binRows) + binRows) % binRows;
                    }
                    const g = bg + dg;
                    if (g < 0 || g >= binGates) continue;
                    const b = r * binGates + g;
                    if (count[b] >= MIN_BIN_COUNT) {
                        s += sum[b];
                        c += count[b];
                    }
                }
            }
            if (c) return [s / c, ring];
        }
        return [0, reach + 1];
    }
}
