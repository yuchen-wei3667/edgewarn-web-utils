import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';

/**
 * Monthly climate indices from NOAA's text files: the Oceanic Niño Index (CPC, three-month seasons), the
 * Multivariate ENSO Index v2 (PSL, two-month seasons in a year-per-row table) and the Arctic Oscillation,
 * North Atlantic Oscillation and Pacific/North American indices (CPC, one row per month). Each reads into
 * one series of monthly values. Neither host was checked for CORS, so hosts pass proxies as base URLs or
 * a fetch that rewrites the URL.
 */

export const CPC_BASE_URL = 'https://www.cpc.ncep.noaa.gov';
export const PSL_BASE_URL = 'https://psl.noaa.gov';

export type ClimateIndexId = 'oni' | 'mei' | 'ao' | 'nao' | 'pna';
/** The text layouts: `oni` (season, year, total, anomaly), `table` (year then twelve values), `monthly` (year, month, value). */
export type ClimateIndexFormat = 'oni' | 'table' | 'monthly';

export interface ClimateIndexInfo {
    id: ClimateIndexId;
    label: string;
    provider: 'cpc' | 'psl';
    /** Path on the provider's site. */
    path: string;
    format: ClimateIndexFormat;
    /** Months a value averages over: 3 for ONI, 2 for MEI, 1 for the others. */
    months: 1 | 2 | 3;
    /** First year of the record. */
    since: number;
}

export const CLIMATE_INDICES: Readonly<Record<ClimateIndexId, ClimateIndexInfo>> = {
    oni: {
        id: 'oni',
        label: 'Oceanic Niño Index',
        provider: 'cpc',
        path: 'data/indices/oni.ascii.txt',
        format: 'oni',
        months: 3,
        since: 1950,
    },
    mei: {
        id: 'mei',
        label: 'Multivariate ENSO Index v2',
        provider: 'psl',
        path: 'enso/mei/data/meiv2.data',
        format: 'table',
        months: 2,
        since: 1979,
    },
    ao: {
        id: 'ao',
        label: 'Arctic Oscillation',
        provider: 'cpc',
        path: 'products/precip/CWlink/daily_ao_index/monthly.ao.index.b50.current.ascii',
        format: 'monthly',
        months: 1,
        since: 1950,
    },
    nao: {
        id: 'nao',
        label: 'North Atlantic Oscillation',
        provider: 'cpc',
        path: 'products/precip/CWlink/pna/norm.nao.monthly.b5001.current.ascii',
        format: 'monthly',
        months: 1,
        since: 1950,
    },
    pna: {
        id: 'pna',
        label: 'Pacific/North American pattern',
        provider: 'cpc',
        path: 'products/precip/CWlink/pna/norm.pna.monthly.b5001.current.ascii',
        format: 'monthly',
        months: 1,
        since: 1950,
    },
};

/**
 * One value. `month` is the month the value centres on: January for ONI's DJF and for MEI's DJ (its
 * later month, since a two-month season has no middle), and the month itself for the monthly indices.
 */
export interface ClimateIndexValue {
    year: number;
    /** 1 to 12. */
    month: number;
    /** UTC midnight on the first of `month`. */
    timeMs: number;
    value: number;
}

export interface ClimateIndexSeries {
    id: ClimateIndexId;
    label: string;
    /** Oldest first, one per month, missing months left out. */
    values: ClimateIndexValue[];
}

export interface ClimateIndexConfig extends ClientConfig {
    /** CPC site root or a proxy for it; defaults to {@link CPC_BASE_URL}. */
    cpcBaseUrl?: string;
    /** PSL site root or a proxy for it; defaults to {@link PSL_BASE_URL}. */
    pslBaseUrl?: string;
}

export function climateIndexUrl(
    id: ClimateIndexId,
    config: Pick<ClimateIndexConfig, 'cpcBaseUrl' | 'pslBaseUrl'> = {},
): string {
    const info = CLIMATE_INDICES[id];
    if (!info) throw new RangeError(`No climate index ${String(id)}`);
    const base =
        info.provider === 'cpc' ? (config.cpcBaseUrl ?? CPC_BASE_URL) : (config.pslBaseUrl ?? PSL_BASE_URL);
    return `${base}/${info.path}`;
}

const SEASONS = ['DJF', 'JFM', 'FMA', 'MAM', 'AMJ', 'MJJ', 'JJA', 'JAS', 'ASO', 'SON', 'OND', 'NDJ'];

function point(year: number, month: number, value: number): ClimateIndexValue | null {
    if (!Number.isInteger(year) || month < 1 || month > 12 || !Number.isFinite(value)) return null;
    return { year, month, timeMs: Date.UTC(year, month - 1, 1), value };
}

const byTime = (values: ClimateIndexValue[]) => values.sort((a, b) => a.timeMs - b.timeMs);

/** CPC's ONI table: `DJF 1950 25.01 -1.32` rows; the value is the anomaly, centred on the season's middle month. */
export function parseOni(text: string): ClimateIndexValue[] {
    const out: ClimateIndexValue[] = [];
    for (const line of text.split('\n')) {
        const m = /^\s*([A-Z]{3})\s+(\d{4})\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*$/.exec(line);
        const season = m ? SEASONS.indexOf(m[1]) : -1;
        if (!m || season < 0) continue;
        const p = point(Number(m[2]), season + 1, Number(m[4]));
        if (p) out.push(p);
    }
    return byTime(out);
}

/** CPC's monthly index files: `1950    1   -0.0603` rows (Fortran exponents allowed). */
export function parseMonthlyIndex(text: string): ClimateIndexValue[] {
    const out: ClimateIndexValue[] = [];
    for (const line of text.split('\n')) {
        const m = /^\s*(\d{4})\s+(\d{1,2})\s+(-?\d*\.?\d+(?:[Ee][+-]?\d+)?)\s*$/.exec(line);
        if (!m) continue;
        const v = Number(m[3]);
        if (v <= -99) continue;
        const p = point(Number(m[1]), Number(m[2]), v);
        if (p) out.push(p);
    }
    return byTime(out);
}

/**
 * PSL's year-per-row tables (`meiv2.data` and the `data/correlation` files): a line with the first and
 * last year, one row per year of the year and twelve values, then a line holding the missing value and
 * notes. Values at or below the missing value (or at -99.9 and below when the line is absent) are left
 * out, and so are rows outside the stated years.
 */
export function parsePslTable(text: string): ClimateIndexValue[] {
    const lines = text.split('\n');
    const range = /^\s*(\d{4})\s+(\d{4})\s*$/.exec(lines[0] ?? '');
    const [first, last] = range ? [Number(range[1]), Number(range[2])] : [-Infinity, Infinity];
    let missing = -99.9;
    for (const line of lines.slice(1)) {
        const m = /^\s*(-\d+(?:\.\d+)?)\s*$/.exec(line);
        if (m) missing = Number(m[1]);
    }
    const out: ClimateIndexValue[] = [];
    for (const line of lines.slice(range ? 1 : 0)) {
        const cells = line.trim().split(/\s+/);
        if (cells.length !== 13 || !/^\d{4}$/.test(cells[0])) continue;
        const year = Number(cells[0]);
        if (year < first || year > last) continue;
        for (let k = 1; k <= 12; k++) {
            const v = Number(cells[k]);
            if (!Number.isFinite(v) || v <= missing + 1e-6) continue;
            const p = point(year, k, v);
            if (p) out.push(p);
        }
    }
    return byTime(out);
}

/** The values of an index's text in its own layout. */
export function parseClimateIndex(id: ClimateIndexId, text: string): ClimateIndexSeries {
    const info = CLIMATE_INDICES[id];
    const values =
        info.format === 'oni'
            ? parseOni(text)
            : info.format === 'table'
              ? parsePslTable(text)
              : parseMonthlyIndex(text);
    return { id, label: info.label, values };
}

export async function fetchClimateIndex(
    id: ClimateIndexId,
    config: ClimateIndexConfig = {},
    signal?: AbortSignal,
): Promise<ClimateIndexSeries> {
    const response = await request(config, climateIndexUrl(id, config), { signal });
    if (!response.ok) throw new Error(`${CLIMATE_INDICES[id].label} request failed: HTTP ${response.status}`);
    return parseClimateIndex(id, await response.text());
}

/** The value for a year and month, or null when the series has none. */
export function climateIndexAt(
    series: Pick<ClimateIndexSeries, 'values'>,
    year: number,
    month: number,
): number | null {
    return series.values.find((v) => v.year === year && v.month === month)?.value ?? null;
}
