import { csvRecords } from './csv-rows.ts';
import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';

/**
 * NOAA's U.S. Climate Normals in their public bucket: one CSV per station, kind and period,
 * `normals-<kind>/<period>/access/<GHCN id>.csv`. Each element (`DLY-TMAX-NORMAL`, `MLY-PRCP-NORMAL`,
 * `HLY-TEMP-10PCTL`...) has a value column and three companions: a measurement flag, a completeness
 * flag and the number of years behind it. Values keep the file's units (°F, inches, degree days,
 * percent); the element name says which.
 */

export const NORMALS_BUCKET_URL = 'https://noaa-normals-pds.s3.amazonaws.com';

export type NormalsKind = 'daily' | 'monthly' | 'hourly' | 'annualseasonal';
export type NormalsPeriod = '1991-2020' | '1981-2010' | '2006-2020';

export interface NormalsConfig extends ClientConfig {
    /** Bucket URL; defaults to {@link NORMALS_BUCKET_URL}. */
    baseUrl?: string;
}

/** `USW00013967` and the like: two letters, a network code and an 8-character station number. */
const GHCN_ID = /^[A-Z]{2}[A-Z0-9]{9}$/;

export function normalsUrl(
    station: string,
    kind: NormalsKind,
    period: NormalsPeriod = '1991-2020',
    baseUrl = NORMALS_BUCKET_URL,
): string {
    if (!GHCN_ID.test(station)) throw new RangeError(`Not a GHCN station id: ${station}`);
    return `${baseUrl}/normals-${kind}/${period}/access/${station}.csv`;
}

export interface NormalsValue {
    /** Null when missing or undefined for the station. */
    value: number | null;
    /** Measurement flag (`M` missing, `X` a nonzero value that rounds to zero...), null when blank. */
    measFlag: string | null;
    /** Completeness flag (`S` standard, `R` representative, `P` provisional, `E` estimated), null when blank. */
    compFlag: string | null;
    /** Years of record behind the value. */
    years: number | null;
}

export interface NormalsRow {
    /** 1 to 12; null in an annual row. */
    month: number | null;
    /** Day of the month in a daily or hourly row, else null. */
    day: number | null;
    /** Hour (local standard time, 1 to 24) in an hourly row, else null. */
    hour: number | null;
    values: Record<string, NormalsValue>;
}

export interface StationNormals {
    station: string;
    name: string;
    lat: number | null;
    lon: number | null;
    elevationM: number | null;
    /** Element names in file order. */
    elements: string[];
    rows: NormalsRow[];
}

/** Placeholder values the files use instead of a number; the 1981-2010 files spell some out. */
const SPECIAL: Record<string, number | null> = {
    '-9999': null, // missing
    '-8888': null, // not defined for the station
    '-6666': null, // too few years
    '-7777': 0, // nonzero but rounds to zero
    '-5555': 0, // zero, from a zero-probability distribution
};

function num(raw: string | undefined): number | null {
    const t = raw?.trim() ?? '';
    if (t === '') return null;
    const v = Number(t);
    if (!Number.isFinite(v)) return null;
    const key = String(Math.trunc(v));
    return key in SPECIAL && v === Math.trunc(v) ? SPECIAL[key] : v;
}

const flag = (raw: string | undefined) => {
    const t = raw?.trim() ?? '';
    return t === '' ? null : t;
};

/** A month, day or hour column; 99 and blanks mean the row has none. */
function part(raw: string | undefined): number | null {
    const v = num(raw);
    return v === null || v === 99 ? null : v;
}

const META = new Set([
    'STATION',
    'DATE',
    'LATITUDE',
    'LONGITUDE',
    'ELEVATION',
    'NAME',
    'month',
    'day',
    'hour',
]);

/** One station's normals file. Rows keep the file's order. */
export function parseNormalsCsv(text: string): StationNormals {
    const records = csvRecords(text);
    const first = records[0] ?? {};
    const elements = Object.keys(first).filter(
        (k) => !META.has(k) && !/^(?:meas_flag|comp_flag|years)_/.test(k),
    );
    const rows = records.map((r) => {
        // Older files may lack the month, day and hour columns; DATE is `MM`, `MM-DD` or `MM-DDTHH:...`.
        const date = /^(\d{2})(?:-(\d{2}))?(?:T(\d{2}))?/.exec((r.DATE ?? '').trim());
        const values: Record<string, NormalsValue> = {};
        for (const el of elements)
            values[el] = {
                value: num(r[el]),
                measFlag: flag(r[`meas_flag_${el}`]),
                compFlag: flag(r[`comp_flag_${el}`]),
                years: num(r[`years_${el}`]),
            };
        return {
            month: 'month' in r ? part(r.month) : date ? +date[1] : null,
            day: 'day' in r ? part(r.day) : date?.[2] ? +date[2] : null,
            hour: 'hour' in r ? part(r.hour) : date?.[3] ? +date[3] : null,
            values,
        };
    });
    return {
        station: (first.STATION ?? '').trim(),
        name: (first.NAME ?? '').trim(),
        lat: num(first.LATITUDE),
        lon: num(first.LONGITUDE),
        elevationM: num(first.ELEVATION),
        elements,
        rows,
    };
}

export interface NormalsKey {
    month?: number | null;
    day?: number | null;
    hour?: number | null;
}

/** The row for a month, day and hour; parts the file does not have are ignored. */
export function normalsRow(normals: StationNormals, key: NormalsKey): NormalsRow | undefined {
    return normals.rows.find(
        (r) =>
            (r.month === null || key.month == null || r.month === key.month) &&
            (r.day === null || key.day == null || r.day === key.day) &&
            (r.hour === null || key.hour == null || r.hour === key.hour),
    );
}

/** One element's value for a month, day and hour, or null. */
export function normalValue(normals: StationNormals, element: string, key: NormalsKey): number | null {
    return normalsRow(normals, key)?.values[element]?.value ?? null;
}

/** The month and day of a UTC time, as a daily file's key. */
export function normalsDayKey(timeMs: number): NormalsKey {
    const d = new Date(timeMs);
    return { month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** A station's normals of one kind and period. A station without that file answers null. */
export async function fetchNormals(
    station: string,
    kind: NormalsKind,
    period: NormalsPeriod = '1991-2020',
    config: NormalsConfig = {},
    signal?: AbortSignal,
): Promise<StationNormals | null> {
    const url = normalsUrl(station, kind, period, config.baseUrl);
    const response = await request({ userAgent: null, ...config }, url, { signal });
    if (response.status === 404 || response.status === 403) return null;
    if (!response.ok) throw new Error(`Normals request failed: HTTP ${response.status}`);
    return parseNormalsCsv(await response.text());
}
