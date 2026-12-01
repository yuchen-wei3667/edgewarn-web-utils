import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';
import { KT_PER_MS, M_PER_FT } from './surface-obs.ts';
import type { TimeRange } from '../../time/listing.ts';

/**
 * NOAA's National Data Buoy Center: the station list (`activestations.xml`), the newest observation of
 * every station (`data/latest_obs/latest_obs.txt`), the last 45 days of one station
 * (`data/realtime2/<ID>.txt`) and its yearly archive (`data/historical/stdmet/<id>h<year>.txt.gz`). The
 * text files are whitespace columns under a `#` header naming them; this reads them by name, so the older
 * layouts (no minute column, two-digit years, `BAR` for pressure) read too. NDBC was not checked for
 * CORS, so hosts pass a proxy as `baseUrl` or a fetch that rewrites the URL.
 */

export const NDBC_BASE_URL = 'https://www.ndbc.noaa.gov';
/** Days the realtime file reaches back. */
export const NDBC_REALTIME_DAYS = 45;
/** Longest range `fetchNdbcRange` reads, in calendar years. */
export const NDBC_MAX_YEARS = 3;

export interface NdbcConfig extends ClientConfig {
    /** Site root or a proxy for it; defaults to {@link NDBC_BASE_URL}. */
    baseUrl?: string;
}

/** A station from `activestations.xml`. */
export interface NdbcStation {
    id: string;
    name: string;
    lat: number;
    lon: number;
    elevationM: number | null;
    owner: string | null;
    program: string | null;
    /** `buoy`, `fixed`, `dart`, `oilrig`, `other`... as NDBC writes it. */
    type: string | null;
    /** Reports standard meteorology. */
    met: boolean;
    currents: boolean;
    waterQuality: boolean;
    dart: boolean;
}

/** One buoy or coastal station report in metric units; null where the station sent nothing. */
export interface BuoyOb {
    station: string;
    timeMs: number;
    /** Only `latest_obs.txt` carries a position; per-station files leave these null. */
    lat: number | null;
    lon: number | null;
    windDirDeg: number | null;
    windSpeedKt: number | null;
    gustKt: number | null;
    /** Significant wave height. */
    waveHeightM: number | null;
    /** Dominant and average wave periods. */
    dominantPeriodS: number | null;
    averagePeriodS: number | null;
    /** Direction the dominant waves come from. */
    waveDirDeg: number | null;
    pressureHpa: number | null;
    /** Three-hour pressure tendency. */
    pressureTendencyHpa: number | null;
    airTempC: number | null;
    waterTempC: number | null;
    dewpointC: number | null;
    visibilityM: number | null;
    /** Water level above mean lower low water. */
    tideM: number | null;
}

const M_PER_NMI = 1852;
const ID = /^[A-Za-z0-9]{4,7}$/;

function checkId(station: string): string {
    if (!ID.test(station)) throw new RangeError(`Not an NDBC station id: ${station}`);
    return station;
}

export const ndbcStationsUrl = (baseUrl = NDBC_BASE_URL): string => `${baseUrl}/activestations.xml`;
export const ndbcLatestUrl = (baseUrl = NDBC_BASE_URL): string => `${baseUrl}/data/latest_obs/latest_obs.txt`;
/** The last 45 days of a station. Realtime file names are upper case. */
export const ndbcRealtimeUrl = (station: string, baseUrl = NDBC_BASE_URL): string =>
    `${baseUrl}/data/realtime2/${checkId(station).toUpperCase()}.txt`;
/** One year of a station's standard meteorology. Archive file names are lower case. */
export function ndbcHistoricalUrl(station: string, year: number, baseUrl = NDBC_BASE_URL): string {
    if (!Number.isInteger(year) || year < 1970 || year > 9999)
        throw new RangeError(`Not an archive year: ${year}`);
    return `${baseUrl}/data/historical/stdmet/${checkId(station).toLowerCase()}h${year}.txt.gz`;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s: string) =>
    s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) =>
        e[0] === '#'
            ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
            : ENTITIES[e],
    );

/** Stations of `activestations.xml`; an entry without a position is skipped. */
export function parseNdbcStations(xml: string): NdbcStation[] {
    const out: NdbcStation[] = [];
    for (const m of xml.matchAll(/<station\b([^>]*?)\/?>/g)) {
        const a: Record<string, string> = {};
        for (const p of m[1].matchAll(/([A-Za-z_]+)="([^"]*)"/g)) a[p[1]] = unescapeXml(p[2]);
        const lat = Number(a.lat);
        const lon = Number(a.lon);
        if (
            !a.id ||
            a.lat === undefined ||
            a.lon === undefined ||
            !Number.isFinite(lat) ||
            !Number.isFinite(lon)
        )
            continue;
        const elev = a.elev === undefined || a.elev === '' ? Number.NaN : Number(a.elev);
        out.push({
            id: a.id.toUpperCase(),
            name: a.name || a.id,
            lat,
            lon,
            elevationM: Number.isFinite(elev) ? elev : null,
            owner: a.owner || null,
            program: a.pgm || null,
            type: a.type || null,
            met: a.met === 'y',
            currents: a.currents === 'y',
            waterQuality: a.waterquality === 'y',
            dart: a.dart === 'y',
        });
    }
    return out;
}

/** Older headers name some columns differently. */
const ALIASES: Record<string, string> = {
    YYYY: 'YY',
    YEAR: 'YY',
    WD: 'WDIR',
    DIR: 'WDIR',
    SPD: 'WSPD',
    BAR: 'PRES',
};

/** The archive writes a missing value as a run of nines whose width depends on the column. */
const SENTINEL: Record<string, number> = {
    WDIR: 999,
    MWD: 999,
    WSPD: 99,
    GST: 99,
    WVHT: 99,
    DPD: 99,
    APD: 99,
    PRES: 9999,
    ATMP: 999,
    WTMP: 999,
    DEWP: 999,
    VIS: 99,
    TIDE: 99,
    PTDY: 99,
};

/** The column names of the first `#` line, with `#` dropped and old names mapped to current ones. */
function header(line: string): string[] {
    return (
        line
            .replace(/^#/, '')
            .trim()
            .split(/\s+/)
            // Month is `MM` and minute `mm`; every other name is matched without case.
            .map((name) => (name === 'mm' ? 'MN' : (ALIASES[name.toUpperCase()] ?? name.toUpperCase())))
    );
}

function reader(cols: string[], fields: string[]) {
    return (name: string, k = 1, digits = 1): number | null => {
        const i = cols.indexOf(name);
        const raw = i < 0 ? undefined : fields[i];
        if (raw === undefined || raw === 'MM' || raw === '') return null;
        const v = Number(raw);
        if (!Number.isFinite(v)) return null;
        const missing = SENTINEL[name];
        if (missing !== undefined && v >= missing && /^9+(?:\.0*)?$/.test(raw.replace(/^\+/, '')))
            return null;
        return k === 1 ? v : Math.round(v * k * 10 ** digits) / 10 ** digits;
    };
}

function observation(
    station: string,
    timeMs: number,
    lat: number | null,
    lon: number | null,
    value: ReturnType<typeof reader>,
): BuoyOb {
    const speed = value('WSPD', KT_PER_MS);
    const dir = value('WDIR');
    return {
        station,
        timeMs,
        lat,
        lon,
        windDirDeg: speed === 0 ? null : dir,
        windSpeedKt: speed,
        gustKt: value('GST', KT_PER_MS),
        waveHeightM: value('WVHT'),
        dominantPeriodS: value('DPD'),
        averagePeriodS: value('APD'),
        waveDirDeg: value('MWD'),
        pressureHpa: value('PRES'),
        pressureTendencyHpa: value('PTDY'),
        airTempC: value('ATMP'),
        waterTempC: value('WTMP'),
        dewpointC: value('DEWP'),
        visibilityM: value('VIS', M_PER_NMI, 0),
        tideM: value('TIDE', M_PER_FT, 2),
    };
}

function timeOf(value: (name: string) => number | null): number {
    let year = value('YY');
    const month = value('MM');
    const day = value('DD');
    const hour = value('HH');
    const minute = value('MN') ?? 0;
    if (year === null || month === null || day === null || hour === null) return Number.NaN;
    // Files before 1999 write the year in two digits.
    if (year < 100) year += 1900;
    const ms = Date.UTC(year, month - 1, day, hour, minute);
    const d = new Date(ms);
    return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? ms : Number.NaN;
}

/** Rows of a whitespace-column text file under its `#` header, as `[columns, fields]` pairs. */
function* table(text: string): Generator<[string[], string[]]> {
    let cols: string[] | null = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#')) {
            cols ??= header(line);
            continue;
        }
        // Archive files before 2007 start with an unmarked header line.
        if (/^[A-Za-z]/.test(line)) {
            cols ??= header(line);
            continue;
        }
        if (cols === null) continue;
        yield [cols, line.split(/\s+/)];
    }
}

/**
 * A station's realtime or archive file, oldest first. `station` names the reports, since the file
 * itself does not. Rows with an impossible time are skipped.
 */
export function parseNdbcStdmet(text: string, station: string): BuoyOb[] {
    const out: BuoyOb[] = [];
    for (const [cols, fields] of table(text)) {
        const value = reader(cols, fields);
        const timeMs = timeOf(value);
        if (Number.isFinite(timeMs)) out.push(observation(station.toUpperCase(), timeMs, null, null, value));
    }
    return out.sort((a, b) => a.timeMs - b.timeMs);
}

/** Every station's newest report from `latest_obs.txt`, with its position. */
export function parseNdbcLatest(text: string): BuoyOb[] {
    const out: BuoyOb[] = [];
    for (const [cols, fields] of table(text)) {
        const value = reader(cols, fields);
        const station = fields[cols.indexOf('STN')];
        const timeMs = timeOf(value);
        if (!station || !Number.isFinite(timeMs)) continue;
        out.push(observation(station.toUpperCase(), timeMs, value('LAT'), value('LON'), value));
    }
    return out;
}

async function text(
    config: NdbcConfig,
    url: string,
    what: string,
    signal?: AbortSignal,
): Promise<string | null> {
    const response = await request(config, url, { signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`NDBC ${what} request failed: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Archive files come gzipped; a server or proxy may already have unpacked one.
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return new Response(stream).text();
    }
    return new TextDecoder().decode(bytes);
}

export async function fetchNdbcStations(
    config: NdbcConfig = {},
    signal?: AbortSignal,
): Promise<NdbcStation[]> {
    const xml = await text(config, ndbcStationsUrl(config.baseUrl), 'station list', signal);
    return xml === null ? [] : parseNdbcStations(xml);
}

export async function fetchNdbcLatest(config: NdbcConfig = {}, signal?: AbortSignal): Promise<BuoyOb[]> {
    const body = await text(config, ndbcLatestUrl(config.baseUrl), 'latest observations', signal);
    return body === null ? [] : parseNdbcLatest(body);
}

/** A station's last 45 days, oldest first; empty when the station has no realtime file. */
export async function fetchNdbcRealtime(
    station: string,
    config: NdbcConfig = {},
    signal?: AbortSignal,
): Promise<BuoyOb[]> {
    const body = await text(config, ndbcRealtimeUrl(station, config.baseUrl), 'realtime', signal);
    return body === null ? [] : parseNdbcStdmet(body, station);
}

/** One archived year of a station, oldest first; empty when NDBC has no file for that year. */
export async function fetchNdbcYear(
    station: string,
    year: number,
    config: NdbcConfig = {},
    signal?: AbortSignal,
): Promise<BuoyOb[]> {
    const body = await text(config, ndbcHistoricalUrl(station, year, config.baseUrl), 'archive', signal);
    return body === null ? [] : parseNdbcStdmet(body, station);
}

/**
 * A station's reports inside `range`, oldest first. The realtime file serves what lies inside its last 45
 * days (from `config.now`), and yearly archives the rest. The current year is not archived until it ends,
 * so older parts of it may come back empty.
 */
export async function fetchNdbcRange(
    station: string,
    range: TimeRange,
    config: NdbcConfig = {},
    signal?: AbortSignal,
): Promise<BuoyOb[]> {
    if (!(range.endMs >= range.startMs)) throw new RangeError('Time range ends before it starts');
    const first = new Date(range.startMs).getUTCFullYear();
    const last = new Date(range.endMs).getUTCFullYear();
    if (last - first + 1 > NDBC_MAX_YEARS)
        throw new RangeError(`NDBC range spans more than ${NDBC_MAX_YEARS} years`);
    const nowMs = (config.now ?? Date.now)();
    const realtimeFrom = nowMs - NDBC_REALTIME_DAYS * 86_400_000;
    const byTime = new Map<number, BuoyOb>();
    const take = (obs: BuoyOb[]) => {
        for (const ob of obs)
            if (ob.timeMs >= range.startMs && ob.timeMs <= range.endMs) byTime.set(ob.timeMs, ob);
    };
    if (range.startMs < realtimeFrom) {
        const thisYear = new Date(nowMs).getUTCFullYear();
        for (let year = first; year <= Math.min(last, thisYear - 1); year++)
            take(await fetchNdbcYear(station, year, config, signal));
    }
    if (range.endMs >= realtimeFrom) take(await fetchNdbcRealtime(station, config, signal));
    return [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
}
