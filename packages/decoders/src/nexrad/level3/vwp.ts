import { messageStartOf } from './digitalRadial.ts';

/**
 * NEXRAD Level III VAD wind profile (product 48, `NVW`). Besides the familiar barb chart of the last eleven
 * volumes, the product carries the VAD algorithm's output for its own volume as text pages in the tabular
 * alphanumeric block: one row per altitude with the wind's components and how well the VAD fit. This reads
 * those rows, the numbers a hodograph or a wind profile needs. ICD 2620001, figures 3-6 and 3-12.
 */

export interface VadLevel {
    /** Height above sea level, m (the product gives hundreds of feet). */
    altitudeM: number;
    /** Eastward and northward wind, m/s. */
    u: number;
    v: number;
    /** Vertical wind, m/s; null where the algorithm did not estimate it. */
    w: number | null;
    /** Direction the wind blows from, degrees. */
    directionDeg: number;
    speedKt: number;
    /** RMS of the fit, knots: the larger, the less the wind is to be trusted. */
    rmsKt: number;
    /** Horizontal divergence, s⁻¹; null where not estimated. */
    divergence: number | null;
    /** Slant range of the circle the fit used, m. */
    slantRangeM: number;
    /** Elevation angle of the scan the fit used, degrees. */
    elevationDeg: number;
}

export interface VadWindProfile {
    /** Volume start, epoch ms. */
    volumeStartMs: number;
    lat: number;
    lon: number;
    /** Radar height above sea level, m. */
    radarHeightM: number;
    /** Lowest altitude first. */
    levels: VadLevel[];
}

const VWP_PRODUCT = 48;
const MESSAGE_HEADER_BYTES = 18;
const DESCRIPTION_BYTES = 102;
const FT = 0.3048;
const NM = 1852;
const MS_PER_DAY = 86_400_000;

/** The text pages of a tabular alphanumeric block, each a list of lines. */
function tabularPages(view: DataView, at: number): string[][] {
    if (at + 8 > view.byteLength || view.getInt16(at) !== -1 || view.getInt16(at + 2) !== 3)
        throw new Error('Invalid Level III tabular block');
    let p = at + 8 + MESSAGE_HEADER_BYTES + DESCRIPTION_BYTES;
    if (p + 4 > view.byteLength || view.getInt16(p) !== -1)
        throw new Error('Invalid Level III tabular block');
    const count = view.getInt16(p + 2);
    p += 4;
    const decoder = new TextDecoder('latin1');
    const pages: string[][] = [];
    for (let page = 0; page < count; page++) {
        const lines: string[] = [];
        for (;;) {
            if (p + 2 > view.byteLength) throw new Error('Truncated Level III tabular block');
            const length = view.getInt16(p);
            p += 2;
            if (length === -1) break;
            if (length < 0 || p + length > view.byteLength)
                throw new Error('Truncated Level III tabular block');
            lines.push(decoder.decode(new Uint8Array(view.buffer, view.byteOffset + p, length)));
            p += length;
        }
        pages.push(lines);
    }
    return pages;
}

const optional = (field: string, factor: number): number | null =>
    field === 'NA' || !Number.isFinite(Number(field)) ? null : Number(field) * factor;

/** Read the VAD algorithm output of a VAD wind profile product (with or without its WMO header). */
export function decodeVadWindProfile(bytes: Uint8Array): VadWindProfile {
    const start = messageStartOf(bytes);
    if (start < 0 || bytes.length < start + MESSAGE_HEADER_BYTES + DESCRIPTION_BYTES)
        throw new Error('Not a Level III product');
    const view = new DataView(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start);
    if (view.getInt16(0) !== VWP_PRODUCT || view.getInt16(MESSAGE_HEADER_BYTES) !== -1)
        throw new Error('Not a VAD wind profile product');
    const hw = (n: number) => view.getInt16(2 * (n - 1));
    const word = (n: number) => view.getUint32(2 * (n - 1));
    const tabular = word(59) * 2;
    if (!tabular) throw new Error('The product has no tabular block');
    const levels: VadLevel[] = [];
    for (const page of tabularPages(view, tabular)) {
        if (!page[0]?.includes('VAD Algorithm Output')) continue;
        for (const line of page.slice(3)) {
            const f = line.trim().split(/\s+/);
            if (f.length < 10 || !/^\d+$/.test(f[0])) continue;
            const [alt, u, v, w, dir, spd, rms, div, srng, elev] = f;
            levels.push({
                altitudeM: Math.round(Number(alt) * 100 * FT),
                u: Number(u),
                v: Number(v),
                w: optional(w, 0.01),
                directionDeg: Number(dir),
                speedKt: Number(spd),
                rmsKt: Number(rms),
                divergence: optional(div, 1e-3),
                slantRangeM: Math.round(Number(srng) * NM),
                elevationDeg: Number(elev),
            });
        }
    }
    return {
        volumeStartMs: (view.getUint16(2 * 20) - 1) * MS_PER_DAY + view.getUint32(2 * 21) * 1000,
        lat: view.getInt32(2 * 10) / 1000,
        lon: view.getInt32(2 * 12) / 1000,
        radarHeightM: Math.round(hw(15) * FT * 10) / 10,
        levels: levels.sort((a, b) => a.altitudeM - b.altitudeM),
    };
}
