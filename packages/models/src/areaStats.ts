import { pointInGeometry } from '@edgewarn/web-utils/geo';
import type { GridProjection } from './projection/types.ts';

/**
 * Statistics of a gridded field over an area: the cells whose centres fall inside a polygon or a lat/lon
 * box, each weighted by its area on the ground, so a lat/lon grid's narrow polar cells and a Lambert
 * grid's stretched edges count for what they cover. Works for any {@link GridProjection}, so the same
 * code serves model fields and MRMS or satellite grids given a projection.
 */

/** A GeoJSON polygon, `[lon, lat]` rings, outer ring first. */
export interface AreaPolygon {
    type: 'Polygon';
    coordinates: number[][][];
}

export interface AreaMultiPolygon {
    type: 'MultiPolygon';
    coordinates: number[][][][];
}

/** Degrees; `west` greater than `east` crosses the antimeridian. */
export interface AreaBox {
    west: number;
    south: number;
    east: number;
    north: number;
}

export type StatsArea = AreaPolygon | AreaMultiPolygon | AreaBox;

/** The cells of a grid inside an area. */
export interface AreaSamples {
    /** Finite values of the cells inside, in scan order. */
    values: Float64Array;
    /** Each value's cell area, km². */
    weightsKm2: Float64Array;
    /** Index (`j * nx + i`) of each value's cell. */
    cells: Uint32Array;
    /** Cells inside whose value was missing (NaN or not finite). */
    missing: number;
}

export interface AreaSampleOptions {
    /** Weight every cell the same (1 km² each) instead of by its area. */
    unweighted?: boolean;
}

const KM_PER_DEG = 111.32;
const D2R = Math.PI / 180;

const isBox = (area: StatsArea): area is AreaBox => !('type' in area);

const wrap180 = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

function insideBox(box: AreaBox, lat: number, lon: number): boolean {
    if (lat < box.south || lat > box.north) return false;
    const west = wrap180(box.west);
    const east = wrap180(box.east);
    const x = wrap180(lon);
    return west <= east ? x >= west && x <= east : x >= west || x <= east;
}

/** Points along the area's outline, closely enough spaced to bound it in grid space. */
function outline(area: StatsArea): [number, number][] {
    const rings: number[][][] = isBox(area)
        ? [
              [
                  [area.west, area.south],
                  [area.east < area.west ? area.east + 360 : area.east, area.south],
                  [area.east < area.west ? area.east + 360 : area.east, area.north],
                  [area.west, area.north],
                  [area.west, area.south],
              ],
          ]
        : area.type === 'Polygon'
          ? area.coordinates.slice(0, 1)
          : area.coordinates.map((p) => p[0] ?? []);
    const out: [number, number][] = [];
    for (const ring of rings)
        for (let k = 1; k < ring.length; k++) {
            const [lon0, lat0] = ring[k - 1];
            const [lon1, lat1] = ring[k];
            const n = Math.max(1, Math.ceil(Math.max(Math.abs(lon1 - lon0), Math.abs(lat1 - lat0)) / 0.25));
            for (let s = 0; s <= n; s++)
                out.push([lat0 + ((lat1 - lat0) * s) / n, lon0 + ((lon1 - lon0) * s) / n]);
        }
    return out;
}

/** Ground area of the cell centred on (i, j), km², from the corners half a cell away. */
function cellAreaKm2(proj: GridProjection, i: number, j: number): number {
    const [latW, lonW] = proj.inverse(i - 0.5, j);
    const [latE, lonE] = proj.inverse(i + 0.5, j);
    const [latS, lonS] = proj.inverse(i, j - 0.5);
    const [latN, lonN] = proj.inverse(i, j + 0.5);
    const cos = Math.cos(((latW + latE + latS + latN) / 4) * D2R);
    const ax = wrap180(lonE - lonW) * KM_PER_DEG * cos;
    const ay = (latE - latW) * KM_PER_DEG;
    const bx = wrap180(lonN - lonS) * KM_PER_DEG * cos;
    const by = (latN - latS) * KM_PER_DEG;
    return Math.abs(ax * by - ay * bx);
}

/**
 * The cells of `values` (one per grid cell, scan order) whose centres lie inside `area`. Only the cells
 * within the area's outline in grid space are tested, so a small area on a big grid stays cheap.
 */
export function areaSamples(
    proj: GridProjection,
    values: ArrayLike<number>,
    area: StatsArea,
    opts: AreaSampleOptions = {},
): AreaSamples {
    const { nx, ny } = proj;
    if (values.length !== nx * ny) throw new RangeError(`Expected ${nx * ny} values, got ${values.length}`);
    let i0 = Infinity;
    let i1 = -Infinity;
    let j0 = Infinity;
    let j1 = -Infinity;
    for (const [lat, lon] of outline(area)) {
        const [x, y] = proj.forward(lat, lon);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        i0 = Math.min(i0, x);
        i1 = Math.max(i1, x);
        j0 = Math.min(j0, y);
        j1 = Math.max(j1, y);
    }
    // An outline that wraps the grid's seam spans most of it in i: test every column.
    if (i1 - i0 > nx / 2) [i0, i1] = [0, nx - 1];
    const ia = Math.max(0, Math.floor(i0) - 1);
    const ib = Math.min(nx - 1, Math.ceil(i1) + 1);
    const ja = Math.max(0, Math.floor(j0) - 1);
    const jb = Math.min(ny - 1, Math.ceil(j1) + 1);

    const inside = isBox(area)
        ? (lat: number, lon: number) => insideBox(area, lat, lon)
        : (lat: number, lon: number) =>
              pointInGeometry(lat, lon, area as Parameters<typeof pointInGeometry>[2]);
    const vals: number[] = [];
    const weights: number[] = [];
    const cells: number[] = [];
    let missing = 0;
    for (let j = ja; j <= jb; j++)
        for (let i = ia; i <= ib; i++) {
            const [lat, lon] = proj.inverse(i, j);
            if (!inside(lat, lon)) continue;
            const k = j * nx + i;
            const v = values[k];
            if (!Number.isFinite(v)) {
                missing++;
                continue;
            }
            vals.push(v);
            weights.push(opts.unweighted ? 1 : cellAreaKm2(proj, i, j));
            cells.push(k);
        }
    return {
        values: Float64Array.from(vals),
        weightsKm2: Float64Array.from(weights),
        cells: Uint32Array.from(cells),
        missing,
    };
}

export interface AreaStats {
    /** Cells with a value. */
    count: number;
    /** Cells inside with no value. */
    missing: number;
    /** Area of the cells with a value, km². */
    areaKm2: number;
    /** Area-weighted. Null when no cell has a value, as are the rest. */
    mean: number | null;
    /** Area-weighted standard deviation. */
    stdDev: number | null;
    min: number | null;
    max: number | null;
    /** Area-weighted percentiles, keyed by the percent asked for. */
    percentiles: Record<number, number | null>;
    /** Share of the area (0 to 1) at or above each threshold asked for. */
    fractionAtOrAbove: Record<number, number>;
}

export interface AreaStatsOptions {
    /** Percents, 0 to 100. Default 10, 25, 50, 75, 90. */
    percentiles?: readonly number[];
    /** Values whose areal coverage to report. */
    thresholds?: readonly number[];
}

/** Sorted order of the samples, for percentiles. */
function order(s: AreaSamples): Uint32Array {
    const idx = new Uint32Array(s.values.length);
    for (let k = 0; k < idx.length; k++) idx[k] = k;
    return idx.sort((a, b) => s.values[a] - s.values[b]);
}

/**
 * The value below which `p` percent of the area lies: the weighted percentile with each sample at the
 * middle of its weight, interpolated between neighbours (so equal weights give the usual linear rule).
 */
function weightedPercentile(s: AreaSamples, sorted: Uint32Array, total: number, p: number): number {
    const target = (p / 100) * total;
    let below = 0;
    let prevMid = -Infinity;
    let prevVal = s.values[sorted[0]];
    for (const k of sorted) {
        const w = s.weightsKm2[k];
        const mid = below + w / 2;
        if (target <= mid) {
            if (prevMid === -Infinity) return s.values[k];
            return prevVal + ((s.values[k] - prevVal) * (target - prevMid)) / (mid - prevMid);
        }
        below += w;
        prevMid = mid;
        prevVal = s.values[k];
    }
    return prevVal;
}

/** Summary statistics of area samples. */
export function summarizeArea(samples: AreaSamples, opts: AreaStatsOptions = {}): AreaStats {
    const pcts = opts.percentiles ?? [10, 25, 50, 75, 90];
    const thresholds = opts.thresholds ?? [];
    for (const p of pcts) if (!(p >= 0 && p <= 100)) throw new RangeError(`Percentile out of range: ${p}`);
    const n = samples.values.length;
    let total = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let k = 0; k < n; k++) {
        const v = samples.values[k];
        const w = samples.weightsKm2[k];
        total += w;
        sum += v * w;
        if (v < min) min = v;
        if (v > max) max = v;
    }
    const empty = n === 0 || !(total > 0);
    const mean = empty ? null : sum / total;
    let variance = 0;
    if (mean !== null)
        for (let k = 0; k < n; k++) variance += samples.weightsKm2[k] * (samples.values[k] - mean) ** 2;
    const sorted = empty ? null : order(samples);
    const percentiles: Record<number, number | null> = {};
    for (const p of pcts) percentiles[p] = sorted ? weightedPercentile(samples, sorted, total, p) : null;
    const fractionAtOrAbove: Record<number, number> = {};
    for (const t of thresholds) {
        let above = 0;
        for (let k = 0; k < n; k++) if (samples.values[k] >= t) above += samples.weightsKm2[k];
        fractionAtOrAbove[t] = empty ? 0 : above / total;
    }
    return {
        count: n,
        missing: samples.missing,
        areaKm2: total,
        mean,
        stdDev: mean === null ? null : Math.sqrt(variance / total),
        min: empty ? null : min,
        max: empty ? null : max,
        percentiles,
        fractionAtOrAbove,
    };
}

/** {@link areaSamples} then {@link summarizeArea}. */
export function areaStats(
    proj: GridProjection,
    values: ArrayLike<number>,
    area: StatsArea,
    opts: AreaStatsOptions & AreaSampleOptions = {},
): AreaStats {
    return summarizeArea(areaSamples(proj, values, area, opts), opts);
}

export interface Histogram {
    /** Bin edges, ascending; bin `k` holds values from `edges[k]` up to (not including) `edges[k + 1]`, the last bin closed. */
    edges: number[];
    /** Cells per bin. */
    counts: number[];
    /** Area per bin, km². */
    areaKm2: number[];
    /** Share of the binned area per bin, 0 to 1. */
    fractions: number[];
    /** Samples below the first edge and above the last. */
    below: number;
    above: number;
}

export type HistogramOptions =
    /** Explicit edges, ascending, at least two (a colour table's breaks, say). */
    | { edges: readonly number[] }
    /** Bins of a fixed width; the range defaults to the samples' own, widened to whole bins. */
    | { binWidth: number; min?: number; max?: number }
    /** This many equal bins over the samples' range or the one given. Default 20 bins. */
    | { bins?: number; min?: number; max?: number };

function edgesFor(samples: AreaSamples, opts: HistogramOptions): number[] {
    if ('edges' in opts) {
        const e = [...opts.edges];
        if (e.length < 2 || e.some((x, k) => !Number.isFinite(x) || (k > 0 && x <= e[k - 1])))
            throw new RangeError('Histogram edges must be at least two finite, ascending values');
        return e;
    }
    let lo = opts.min ?? Infinity;
    let hi = opts.max ?? -Infinity;
    if (opts.min === undefined || opts.max === undefined)
        for (const v of samples.values) {
            if (opts.min === undefined && v < lo) lo = v;
            if (opts.max === undefined && v > hi) hi = v;
        }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
    if ('binWidth' in opts) {
        const w = opts.binWidth;
        if (!(w > 0)) throw new RangeError('Histogram bin width must be positive');
        const start = opts.min ?? Math.floor(lo / w) * w;
        const n = Math.max(1, Math.ceil((hi - start) / w - 1e-9));
        return Array.from({ length: n + 1 }, (_, k) => start + k * w);
    }
    const bins = opts.bins ?? 20;
    if (!(Number.isInteger(bins) && bins > 0))
        throw new RangeError('Histogram bin count must be a positive integer');
    if (hi === lo) hi = lo + 1;
    return Array.from({ length: bins + 1 }, (_, k) => lo + ((hi - lo) * k) / bins);
}

/** A histogram of area samples, by cell count and by area. */
export function areaHistogram(samples: AreaSamples, opts: HistogramOptions = {}): Histogram {
    const edges = edgesFor(samples, opts);
    const nb = Math.max(0, edges.length - 1);
    const counts = new Array<number>(nb).fill(0);
    const areaKm2 = new Array<number>(nb).fill(0);
    let below = 0;
    let above = 0;
    for (let k = 0; k < samples.values.length; k++) {
        const v = samples.values[k];
        if (nb === 0 || v < edges[0]) {
            below++;
            continue;
        }
        if (v > edges[nb]) {
            above++;
            continue;
        }
        // Binary search for the last edge at or below v; the top edge belongs to the last bin.
        let lo = 0;
        let hi = nb;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (edges[mid] <= v) lo = mid;
            else hi = mid;
        }
        counts[lo]++;
        areaKm2[lo] += samples.weightsKm2[k];
    }
    const binned = areaKm2.reduce((a, b) => a + b, 0);
    return {
        edges,
        counts,
        areaKm2,
        fractions: areaKm2.map((a) => (binned > 0 ? a / binned : 0)),
        below,
        above,
    };
}
