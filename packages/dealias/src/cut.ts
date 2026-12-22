import type { CutField } from '@edgewarn/web-utils/nexrad';
import { dealiasSweep } from './sweep.ts';
import type { DealiasResult } from './sweep.ts';

/** Largest azimuth step, in degrees, for a sweep to count as closing the circle. */
const MAX_FULL_SWEEP_GAP = 2;

/**
 * Dealias a Level II velocity cut. Results are rows * gates in the cut's own row order (the order of
 * `field.azimuths`). Missing and range-folded gates are NaN.
 */
export function dealiasCut(field: CutField): DealiasResult {
    const { moment, rows, gates, data, azimuths, nyquistMps, scale, offset } = field;
    if (moment !== 'VEL') throw new Error(`Cannot dealias moment ${moment}`);
    if (!nyquistMps) throw new Error('Cut has no Nyquist velocity (Level III velocity is already dealiased)');
    const order = Array.from({ length: rows }, (_, r) => r).sort((a, b) => azimuths[a] - azimuths[b]);
    const velocity = new Float32Array(rows * gates);
    order.forEach((from, to) => {
        for (let g = 0; g < gates; g++) {
            const code = data[from * gates + g];
            velocity[to * gates + g] = code < 2 ? NaN : (code - offset) / scale;
        }
    });
    const sorted = Float32Array.from(order, (r) => azimuths[r]);
    const result = dealiasSweep({
        rows,
        gates,
        velocity,
        nyquist: Float32Array.from(order, (r) => nyquistMps[r]),
        azimuths: sorted,
        wrap: isFullCircle(sorted),
    });
    // The sweep is done with its input, so the output in the cut's row order reuses that buffer.
    const folds = new Int8Array(rows * gates);
    order.forEach((to, from) => {
        velocity.set(result.velocity.subarray(from * gates, (from + 1) * gates), to * gates);
        folds.set(result.folds.subarray(from * gates, (from + 1) * gates), to * gates);
    });
    return { ...result, velocity, folds };
}

function isFullCircle(sorted: Float32Array): boolean {
    if (!sorted.length) return false;
    let gap = 360 - sorted[sorted.length - 1] + sorted[0];
    for (let r = 1; r < sorted.length; r++) gap = Math.max(gap, sorted[r] - sorted[r - 1]);
    return gap < MAX_FULL_SWEEP_GAP;
}
