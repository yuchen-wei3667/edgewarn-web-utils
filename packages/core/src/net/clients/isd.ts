import { csvRecords } from './csv-rows.ts';
import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';
import { KT_PER_MS, ceilingOf, maxSkyCover, metarWeather } from './surface-obs.ts';
import type { CloudLayer, SkyCover, SurfaceOb } from './surface-obs.ts';
import type { TimeRange } from '../../time/listing.ts';

/**
 * NCEI's Integrated Surface Database (Global Hourly) in its public bucket: one CSV per station and year,
 * `<year>/<USAF><WBAN>.csv`, from 1901. Each row is one report (METAR, SPECI, SYNOP...) with ISD's coded
 * groups; {@link parseIsdCsv} turns them into {@link SurfaceOb}s.
 */

export const ISD_BUCKET_URL = 'https://noaa-global-hourly-pds.s3.amazonaws.com';
/** Most years one call reads (each is a file of a few MB). */
export const ISD_MAX_YEARS = 3;

export interface IsdConfig extends ClientConfig {
    /** Bucket URL; defaults to {@link ISD_BUCKET_URL}. */
    baseUrl?: string;
}

/** `72353013967` from a USAF and a WBAN number. */
export function isdStationId(usaf: string | number, wban: string | number): string {
    return `${String(usaf).padStart(6, '0')}${String(wban).padStart(5, '0')}`;
}

export function isdUrl(station: string, year: number, baseUrl = ISD_BUCKET_URL): string {
    if (!/^[0-9A-Z]{11}$/.test(station)) throw new RangeError(`Not an ISD station id: ${station}`);
    return `${baseUrl}/${year}/${station}.csv`;
}

const REPORT_TYPES: Record<string, string> = { 'FM-15': 'METAR', 'FM-16': 'SPECI', 'FM-12': 'SYNOP' };
/** Quality codes ISD marks as erroneous. */
const BAD_QUALITY = new Set(['3', '7']);
const COVER: Record<string, SkyCover> = {
    '0': 'CLR',
    '1': 'FEW',
    '2': 'SCT',
    '3': 'BKN',
    '4': 'OVC',
    '5': 'VV',
};

function num(raw: string | undefined, missing: number, scale: number, quality?: string): number | null {
    if (raw === undefined || raw === '') return null;
    const v = Number(raw);
    if (!Number.isFinite(v) || Math.abs(v) === missing) return null;
    if (quality !== undefined && BAD_QUALITY.has(quality)) return null;
    return v / scale;
}

function dec(raw: string | undefined): number | null {
    const v = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
    return Number.isFinite(v) ? v : null;
}

const parts = (group: string | undefined): string[] => (group ? group.split(',') : []);
/** ISD stores wind in tenths of m/s, converted from whole knots; rounding back recovers the report. */
const knots = (ms: number | null) => (ms === null ? null : Math.round(ms * KT_PER_MS));

function wind(group: string | undefined): { dir: number | null; speed: number | null } {
    const [dir, dirQ, type, speed, speedQ] = parts(group);
    const ms = num(speed, 9999, 10, speedQ);
    if (type === 'C') return { dir: null, speed: 0 };
    const d = type === 'V' ? null : num(dir, 999, 1, dirQ);
    return { dir: d, speed: knots(ms) };
}

function layers(row: Record<string, string>): CloudLayer[] {
    const out: CloudLayer[] = [];
    for (let k = 1; k <= 6; k++) {
        const [code, , , height, heightQ] = parts(row[`GD${k}`]);
        const cover = COVER[code ?? ''];
        if (!cover) continue;
        out.push({ cover, baseM: cover === 'CLR' ? null : num(height, 99999, 1, heightQ) });
    }
    return out;
}

function hourlyPrecip(row: Record<string, string>): number | null {
    for (let k = 1; k <= 4; k++) {
        const [period, depth, condition, q] = parts(row[`AA${k}`]);
        if (period !== '01') continue;
        if (condition === '2') return 0;
        return num(depth, 9999, 10, q);
    }
    return null;
}

/** The METAR or SPECI text inside an ISD remark (`MET170… METAR KOKC 280052Z …`), or null. */
export function isdRemarkMetar(remark: string): string | null {
    const at = remark.search(/\b(?:METAR|SPECI) [A-Z0-9]{3,4} \d{6}Z/);
    return at < 0 ? null : remark.slice(at).replace(/=\s*$/, '').trim();
}

/** Every report of an ISD CSV, in file order. Rows without a valid time are skipped. */
export function parseIsdCsv(text: string): SurfaceOb[] {
    const out: SurfaceOb[] = [];
    for (const row of csvRecords(text)) {
        const timeMs = Date.parse(`${row.DATE}Z`);
        if (!row.STATION || !Number.isFinite(timeMs)) continue;
        const w = wind(row.WND);
        const [gust, gustQ] = parts(row.OC1);
        const gustMs = num(gust, 9999, 10, gustQ);
        const [tmp, tmpQ] = parts(row.TMP);
        const [dew, dewQ] = parts(row.DEW);
        const [slp, slpQ] = parts(row.SLP);
        const [alt, altQ] = parts(row.MA1);
        const [vis, visQ] = parts(row.VIS);
        const [cig, cigQ] = parts(row.CIG);
        const clouds = layers(row);
        const cigM = num(cig, 99999, 1, cigQ);
        const metar = isdRemarkMetar(row.REM ?? '');
        const reportType = row.REPORT_TYPE?.trim() ?? '';
        out.push({
            station: row.STATION,
            timeMs,
            lat: dec(row.LATITUDE),
            lon: dec(row.LONGITUDE),
            elevationM: dec(row.ELEVATION),
            reportType: REPORT_TYPES[reportType] ?? (reportType || null),
            tempC: num(tmp, 9999, 10, tmpQ),
            dewpointC: num(dew, 9999, 10, dewQ),
            windDirDeg: w.dir,
            windSpeedKt: w.speed,
            gustKt: knots(gustMs),
            visibilityM: num(vis, 999999, 1, visQ),
            ceilingM: ceilingOf(clouds) ?? (cigM === 22000 ? null : cigM),
            skyCover: maxSkyCover(clouds),
            clouds,
            mslpHpa: num(slp, 99999, 10, slpQ),
            altimeterHpa: num(alt, 99999, 10, altQ),
            precip1hMm: hourlyPrecip(row),
            weather: metar ? metarWeather(metar) : null,
            metar,
        });
    }
    return out;
}

/** One station-year. A year with no file (the station did not report) answers an empty list. */
export async function fetchIsdYear(
    station: string,
    year: number,
    config: IsdConfig = {},
    signal?: AbortSignal,
): Promise<SurfaceOb[]> {
    const response = await request({ userAgent: null, ...config }, isdUrl(station, year, config.baseUrl), {
        signal,
    });
    if (response.status === 404 || response.status === 403) return [];
    if (!response.ok) throw new Error(`ISD request failed: HTTP ${response.status}`);
    return parseIsdCsv(await response.text());
}

/** Reports inside `range`, oldest first, read from each year it touches (at most {@link ISD_MAX_YEARS}). */
export async function fetchIsdRange(
    station: string,
    range: TimeRange,
    config: IsdConfig = {},
    signal?: AbortSignal,
): Promise<SurfaceOb[]> {
    if (!(range.endMs >= range.startMs)) throw new RangeError('Time range ends before it starts');
    const first = new Date(range.startMs).getUTCFullYear();
    const last = new Date(range.endMs).getUTCFullYear();
    if (last - first + 1 > ISD_MAX_YEARS)
        throw new RangeError(`ISD range spans more than ${ISD_MAX_YEARS} years`);
    const out: SurfaceOb[] = [];
    for (let year = first; year <= last; year++) {
        for (const ob of await fetchIsdYear(station, year, config, signal))
            if (ob.timeMs >= range.startMs && ob.timeMs <= range.endMs) out.push(ob);
    }
    return out.sort((a, b) => a.timeMs - b.timeMs);
}
