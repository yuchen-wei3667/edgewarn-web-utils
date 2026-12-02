import { csvRecords } from './csv-rows.ts';
import { isdRemarkMetar } from './isd.ts';
import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';
import { KT_PER_MS, ceilingOf, maxSkyCover, metarWeather } from './surface-obs.ts';
import type { CloudLayer, SkyCover, SurfaceOb } from './surface-obs.ts';
import type { TimeRange } from '../../time/listing.ts';

/**
 * NCEI's Global Historical Climatology Network hourly (GHCNh), the successor to ISD, in its public bucket:
 * one pipe-separated file per station and year, `hourly/access/by-year/<year>/psv/GHCNh_<id>_<year>.psv`.
 * Stations go by their 11-character GHCN id (`USW00013967`). Values come in °C, m/s, hPa, km and mm;
 * {@link parseGhcnhPsv} turns each row into a {@link SurfaceOb}.
 */

export const GHCNH_BUCKET_URL = 'https://noaa-ghcnh-pds.s3.amazonaws.com';
/** Most years one call reads (each is a file of about 10 MB for a busy station). */
export const GHCNH_MAX_YEARS = 3;
const STATION = /^[A-Z0-9-]{11}$/;

export interface GhcnhConfig extends ClientConfig {
    /** Bucket URL; defaults to {@link GHCNH_BUCKET_URL}. */
    baseUrl?: string;
}

export interface GhcnhStation {
    id: string;
    name: string;
    lat: number;
    lon: number;
    elevationM: number | null;
    /** Two-letter US state, or null outside the US. */
    state: string | null;
    icao: string | null;
    wmoId: string | null;
    /** ISO 3166 country code. */
    country: string | null;
}

export function ghcnhUrl(station: string, year: number, baseUrl = GHCNH_BUCKET_URL): string {
    if (!STATION.test(station)) throw new RangeError(`Not a GHCN station id: ${station}`);
    if (!Number.isInteger(year)) throw new RangeError(`Not a year: ${year}`);
    return `${baseUrl}/hourly/access/by-year/${year}/psv/GHCNh_${station}_${year}.psv`;
}

export const ghcnhStationsUrl = (baseUrl = GHCNH_BUCKET_URL): string =>
    `${baseUrl}/hourly/doc/ghcnh-station-list.csv`;

const text = (v: string | undefined): string | null => {
    const t = v?.trim();
    return t ? t : null;
};

/** The station list (`ghcnh-station-list.csv`). Rows without a usable id or position are skipped. */
export function parseGhcnhStations(csv: string): GhcnhStation[] {
    const out: GhcnhStation[] = [];
    for (const row of csvRecords(csv)) {
        const id = row.GHCN_ID?.trim() ?? '';
        const lat = Number(row.LATITUDE);
        const lon = Number(row.LONGITUDE);
        if (!STATION.test(id) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const elevation = Number(row.ELEVATION);
        out.push({
            id,
            name: row.NAME?.trim() ?? '',
            lat,
            lon,
            elevationM:
                row.ELEVATION?.trim() && Number.isFinite(elevation) && elevation > -999 ? elevation : null,
            state: text(row.STATE),
            icao: text(row.ICAO),
            wmoId: text(row.WMO_ID),
            country: text(row.ISO_CODE),
        });
    }
    return out;
}

const MISSING = -9999;
/**
 * Quality codes that mark a value as failed: GHCNh's own checks (lower-case letters) and the legacy
 * "erroneous" codes. Suspect values (2, 6) are kept, as ISD's reader keeps them.
 */
const failed = (q: string | undefined): boolean =>
    q !== undefined && (/^[a-z]$/.test(q) || q === '3' || q === '7');

type Row = Record<string, string>;

function value(row: Row, name: string): number | null {
    const raw = row[name];
    if (raw === undefined || raw.trim() === '') return null;
    const v = Number(raw);
    if (!Number.isFinite(v) || v === MISSING) return null;
    return failed(row[`${name}_Quality_Code`]?.trim()) ? null : v;
}

const knots = (ms: number | null) => (ms === null ? null : Math.round(ms * KT_PER_MS));
const COVERS = new Set<SkyCover>(['CLR', 'FEW', 'SCT', 'BKN', 'OVC', 'VV']);

/** `BKN:07;` → `BKN`. */
function cover(raw: string | undefined): SkyCover | null {
    const code = raw?.split(/[:;]/)[0]?.trim().toUpperCase() as SkyCover | undefined;
    return code && COVERS.has(code) ? code : null;
}

function clouds(row: Row): CloudLayer[] {
    for (const kind of ['sky_cover_summation', 'sky_cover_layer'] as const) {
        const out: CloudLayer[] = [];
        for (let k = 1; k <= 4; k++) {
            const c = cover(row[`${kind}_${k}`]);
            if (!c) continue;
            out.push({ cover: c, baseM: c === 'CLR' ? null : value(row, `${kind}_baseht_${k}`) });
        }
        if (out.length) return out;
    }
    return [];
}

/** Present weather from the automated (AU) groups, else the manual (MW) ones: `TS -RA BR`. */
function presentWeather(row: Row): string | null {
    for (const kind of ['AU', 'MW'] as const) {
        const codes: string[] = [];
        for (let k = 1; k <= 3; k++) {
            const code = row[`pres_wx_${kind}${k}`]?.split(':')[0]?.trim();
            if (code && !failed(row[`pres_wx_${kind}${k}_Quality_Code`]?.trim())) codes.push(code);
        }
        if (codes.length) return codes.join(' ');
    }
    return null;
}

const REPORT_TYPES: Record<string, string> = { FM15: 'METAR', FM16: 'SPECI', FM12: 'SYNOP' };

/** Rows of a GHCNh PSV file as records keyed by the header. */
function psvRecords(psv: string): Row[] {
    const lines = psv.split(/\r?\n/);
    const header = lines[0]?.split('|') ?? [];
    const out: Row[] = [];
    for (let i = 1; i < lines.length; i++) {
        if (!lines[i]) continue;
        const fields = lines[i].split('|');
        const row: Row = {};
        header.forEach((name, k) => {
            row[name] = fields[k] ?? '';
        });
        out.push(row);
    }
    return out;
}

/**
 * Every report of a GHCNh PSV file, in file order. Values that failed quality control are dropped.
 * `precip1hMm` is set for routine hourly reports (FM-15) only, since a special report's total covers
 * the time since the last routine one; a trace reads as 0.
 */
export function parseGhcnhPsv(psv: string): SurfaceOb[] {
    const out: SurfaceOb[] = [];
    for (const row of psvRecords(psv)) {
        const timeMs = Date.parse(`${row.DATE}Z`);
        if (!row.STATION || !Number.isFinite(timeMs)) continue;
        const reportCode =
            row.temperature_Report_Type?.trim() ||
            row.wind_speed_Report_Type?.trim() ||
            row.REM_Report_Type?.trim() ||
            '';
        const metar = isdRemarkMetar(row.REM ?? '');
        const layers = clouds(row);
        const ceiling = value(row, 'ceiling_height');
        const calm = row.wind_direction?.trim() === '000' || value(row, 'wind_speed') === 0;
        const visKm = value(row, 'visibility');
        out.push({
            station: row.STATION,
            timeMs,
            lat: value(row, 'LATITUDE'),
            lon: value(row, 'LONGITUDE'),
            elevationM: value(row, 'ELEVATION'),
            reportType: REPORT_TYPES[reportCode] ?? (reportCode || null),
            tempC: value(row, 'temperature'),
            dewpointC: value(row, 'dew_point_temperature'),
            windDirDeg: calm ? null : value(row, 'wind_direction'),
            windSpeedKt: knots(value(row, 'wind_speed')),
            gustKt: knots(value(row, 'wind_gust')),
            visibilityM: visKm === null ? null : Math.round(visKm * 1000),
            ceilingM: ceilingOf(layers) ?? (ceiling === 22000 ? null : ceiling),
            skyCover: maxSkyCover(layers),
            clouds: layers,
            mslpHpa: value(row, 'sea_level_pressure'),
            altimeterHpa: value(row, 'altimeter'),
            precip1hMm: reportCode === 'FM15' ? value(row, 'precipitation') : null,
            weather: metar ? metarWeather(metar) : presentWeather(row),
            metar,
        });
    }
    return out;
}

/** One station-year. A year with no file (the station did not report) answers an empty list. */
export async function fetchGhcnhYear(
    station: string,
    year: number,
    config: GhcnhConfig = {},
    signal?: AbortSignal,
): Promise<SurfaceOb[]> {
    const response = await request({ userAgent: null, ...config }, ghcnhUrl(station, year, config.baseUrl), {
        signal,
    });
    if (response.status === 404 || response.status === 403) return [];
    if (!response.ok) throw new Error(`GHCNh request failed: HTTP ${response.status}`);
    return parseGhcnhPsv(await response.text());
}

/** Reports inside `range`, oldest first, read from each year it touches (at most {@link GHCNH_MAX_YEARS}). */
export async function fetchGhcnhRange(
    station: string,
    range: TimeRange,
    config: GhcnhConfig = {},
    signal?: AbortSignal,
): Promise<SurfaceOb[]> {
    if (!(range.endMs >= range.startMs)) throw new RangeError('Time range ends before it starts');
    const first = new Date(range.startMs).getUTCFullYear();
    const last = new Date(range.endMs).getUTCFullYear();
    if (last - first + 1 > GHCNH_MAX_YEARS)
        throw new RangeError(`GHCNh range spans more than ${GHCNH_MAX_YEARS} years`);
    const out: SurfaceOb[] = [];
    for (let year = first; year <= last; year++) {
        for (const ob of await fetchGhcnhYear(station, year, config, signal))
            if (ob.timeMs >= range.startMs && ob.timeMs <= range.endMs) out.push(ob);
    }
    return out.sort((a, b) => a.timeMs - b.timeMs);
}

/** The station list, sorted as published. */
export async function fetchGhcnhStations(
    config: GhcnhConfig = {},
    signal?: AbortSignal,
): Promise<GhcnhStation[]> {
    const response = await request({ userAgent: null, ...config }, ghcnhStationsUrl(config.baseUrl), {
        signal,
    });
    if (!response.ok) throw new Error(`GHCNh station list request failed: HTTP ${response.status}`);
    return parseGhcnhStations(await response.text());
}
