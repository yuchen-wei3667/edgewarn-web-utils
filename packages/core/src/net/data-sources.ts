import type { SourceHealthPolicy } from '../time/source-health.ts';

/**
 * Registry entries for the data sources outside the model registry: radar, satellite, MRMS and
 * observations. One entry says where a source lives, how far back it goes, whether a browser can
 * read it directly, how it is listed and how often it updates. Model datasets carry the same facts
 * in their own configs (`/models`).
 */

export type DataSourceKind =
    'radar' | 'satellite' | 'mrms' | 'obs' | 'products' | 'climate' | 'aviation' | 'model';

/**
 * How a source's times are found: `daily` and `hourly` list a bucket one UTC day or hour at a time;
 * `ring` is a rolling buffer with no history (the NEXRAD chunk bucket); `query` is an API asked by
 * time range; `file` is one object per station or period read whole.
 */
export type DataSourceListing = 'daily' | 'hourly' | 'ring' | 'query' | 'file';

export interface DataSourceEntry {
    /** Stable id: `nexrad-l2`, `goes-18`, `mrms`, `isd`... */
    id: string;
    label: string;
    kind: DataSourceKind;
    provider: string;
    /** Base URL the package reads (a bucket or an API root). */
    origin: string;
    /** False for a live-only source that keeps no past data (the NEXRAD chunk ring). */
    history: boolean;
    /** First UTC day with data, `YYYY-MM-DD`; null when it varies by station or is not known. */
    archiveStart: string | null;
    /** Last UTC day with data, `YYYY-MM-DD`; null while the source is still published. */
    archiveEnd: string | null;
    /**
     * `YYYY-MM-DD` a cross-origin request to `origin` last came back with `Access-Control-Allow-Origin`;
     * null when it has not been checked or does not pass, so the host reads it through a proxy.
     */
    corsVerifiedOn: string | null;
    listing: DataSourceListing;
    /** Typical time between frames. */
    cadenceMs: number;
    /** Typical delay from a frame's valid time to its arrival at `origin`. */
    latencyMs: number;
    /** Credit line for a sources panel. */
    attribution: string;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Epoch ms of a `YYYY-MM-DD` day, or NaN. */
export function dayToMs(day: string): number {
    const m = DATE.exec(day);
    if (!m) return Number.NaN;
    const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    return new Date(ms).toISOString().slice(0, 10) === day ? ms : Number.NaN;
}

/**
 * False when the entry rules out data for the UTC day holding `timeMs`: a source without history, or
 * a day outside its archive. True otherwise, including a source whose start varies by station.
 */
export function archiveCovers(
    entry: Pick<DataSourceEntry, 'history' | 'archiveStart' | 'archiveEnd'>,
    timeMs: number,
): boolean {
    if (!entry.history || !Number.isFinite(timeMs)) return false;
    if (entry.archiveStart !== null && timeMs < dayToMs(entry.archiveStart)) return false;
    return entry.archiveEnd === null || timeMs < dayToMs(entry.archiveEnd) + 86_400_000;
}

/** True when a browser can read the source without a proxy. */
export const isCorsReadable = (entry: Pick<DataSourceEntry, 'corsVerifiedOn'>): boolean =>
    entry.corsVerifiedOn !== null;

/** The health policy a source's cadence and latency imply (see `readSourceHealth` in `/time`). */
export function healthPolicyFor(entry: Pick<DataSourceEntry, 'cadenceMs' | 'latencyMs'>): SourceHealthPolicy {
    return { cadenceMs: entry.cadenceMs, latencyMs: entry.latencyMs };
}

/**
 * Problems with a list of entries: duplicate ids, malformed or reversed dates, a CORS date in the
 * future of `todayMs`, non-positive cadence. Empty when the list is sound.
 */
export function validateDataSources(entries: readonly DataSourceEntry[], todayMs = Date.now()): string[] {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
        if (seen.has(e.id)) problems.push(`${e.id}: duplicate id`);
        seen.add(e.id);
        for (const key of ['archiveStart', 'archiveEnd', 'corsVerifiedOn'] as const) {
            const v = e[key];
            if (v !== null && Number.isNaN(dayToMs(v)))
                problems.push(`${e.id}: ${key} is not a YYYY-MM-DD day`);
        }
        if (!e.history && (e.archiveStart !== null || e.archiveEnd !== null)) {
            problems.push(`${e.id}: a source without history has no archive dates`);
        }
        if (e.archiveStart && e.archiveEnd && dayToMs(e.archiveEnd) < dayToMs(e.archiveStart)) {
            problems.push(`${e.id}: archive ends before it starts`);
        }
        if (e.corsVerifiedOn && dayToMs(e.corsVerifiedOn) > todayMs)
            problems.push(`${e.id}: CORS check is dated in the future`);
        if (!(e.cadenceMs > 0)) problems.push(`${e.id}: cadence must be positive`);
        if (!(e.latencyMs >= 0)) problems.push(`${e.id}: latency must not be negative`);
        if (!/^https:\/\//.test(e.origin)) problems.push(`${e.id}: origin must be https`);
    }
    return problems;
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * Surface observations. AWC's METAR API serves recent reports only; ISD (NCEI Global Hourly) keeps the
 * long record as one CSV per station-year, and GHCNh, its successor, as one PSV per station-year from
 * each station's own start; IEM serves ASOS/AWOS archives by query, each station from
 * its own start. NDBC serves buoys and coastal stations, the last 45 days in one file per station and
 * older years in yearly files. AWC, IEM and NDBC were not checked for CORS, so they read through a proxy
 * until they are.
 */
export const OBS_SOURCES: readonly DataSourceEntry[] = [
    {
        id: 'awc-metar',
        label: 'METAR (Aviation Weather Center)',
        kind: 'obs',
        provider: 'NOAA Aviation Weather Center',
        origin: 'https://aviationweather.gov/api/data',
        history: false,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: null,
        listing: 'query',
        cadenceMs: HOUR,
        latencyMs: 10 * MIN,
        attribution: 'NOAA Aviation Weather Center',
    },
    {
        id: 'isd',
        label: 'ISD / Global Hourly',
        kind: 'obs',
        provider: 'NOAA NCEI',
        origin: 'https://noaa-global-hourly-pds.s3.amazonaws.com',
        history: true,
        archiveStart: '1901-01-01',
        archiveEnd: null,
        corsVerifiedOn: '2026-12-01',
        listing: 'file',
        cadenceMs: HOUR,
        latencyMs: 2 * 24 * HOUR,
        attribution: 'NOAA NCEI Integrated Surface Database',
    },
    {
        id: 'ghcnh',
        label: 'GHCNh (Global Hourly)',
        kind: 'obs',
        provider: 'NOAA NCEI',
        origin: 'https://noaa-ghcnh-pds.s3.amazonaws.com',
        history: true,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: '2026-12-02',
        listing: 'file',
        cadenceMs: HOUR,
        latencyMs: 3 * 24 * HOUR,
        attribution: 'NOAA NCEI Global Historical Climatology Network hourly',
    },
    {
        id: 'iem-asos',
        label: 'IEM ASOS/AWOS',
        kind: 'obs',
        provider: 'Iowa Environmental Mesonet',
        origin: 'https://mesonet.agron.iastate.edu',
        history: true,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: null,
        listing: 'query',
        cadenceMs: HOUR,
        latencyMs: 15 * MIN,
        attribution: 'Iowa Environmental Mesonet, Iowa State University',
    },
    {
        id: 'ndbc',
        label: 'NDBC buoys and coastal stations',
        kind: 'obs',
        provider: 'NOAA National Data Buoy Center',
        origin: 'https://www.ndbc.noaa.gov',
        history: true,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: null,
        listing: 'file',
        cadenceMs: HOUR,
        latencyMs: 30 * MIN,
        attribution: 'NOAA National Data Buoy Center',
    },
];

/**
 * Product archives: IEM's warning polygons, SPC discussions and outlooks and NWS text. Products come
 * when they are issued rather than on a clock, and each product's archive starts in a different year,
 * so the start is left open. IEM was not checked for CORS.
 */
export const PRODUCT_SOURCES: readonly DataSourceEntry[] = [
    {
        id: 'iem-products',
        label: 'IEM product archives',
        kind: 'products',
        provider: 'Iowa Environmental Mesonet',
        origin: 'https://mesonet.agron.iastate.edu',
        history: true,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: null,
        listing: 'query',
        cadenceMs: MIN,
        latencyMs: 5 * MIN,
        attribution: 'Iowa Environmental Mesonet, Iowa State University',
    },
];

/**
 * Climate references. The U.S. Climate Normals are fixed tables per station and period, not a time
 * series, so they cover any date; the cadence is the finest table (one row per day). The climate indices
 * (ONI, AO, NAO and PNA from CPC; MEI v2 from PSL) are monthly text files updated about ten days after a
 * month ends; neither host was checked for CORS.
 */
export const CLIMATE_SOURCES: readonly DataSourceEntry[] = [
    {
        id: 'normals',
        label: 'U.S. Climate Normals',
        kind: 'climate',
        provider: 'NOAA NCEI',
        origin: 'https://noaa-normals-pds.s3.amazonaws.com',
        history: true,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: '2026-12-01',
        listing: 'file',
        cadenceMs: 24 * HOUR,
        latencyMs: 0,
        attribution: 'NOAA NCEI U.S. Climate Normals',
    },
    {
        id: 'cpc-indices',
        label: 'Climate indices (CPC)',
        kind: 'climate',
        provider: 'NOAA Climate Prediction Center',
        origin: 'https://www.cpc.ncep.noaa.gov',
        history: true,
        archiveStart: '1950-01-01',
        archiveEnd: null,
        corsVerifiedOn: null,
        listing: 'file',
        cadenceMs: 30 * 24 * HOUR,
        latencyMs: 10 * 24 * HOUR,
        attribution: 'NOAA Climate Prediction Center',
    },
    {
        id: 'psl-indices',
        label: 'Climate indices (PSL)',
        kind: 'climate',
        provider: 'NOAA Physical Sciences Laboratory',
        origin: 'https://psl.noaa.gov',
        history: true,
        archiveStart: '1979-01-01',
        archiveEnd: null,
        corsVerifiedOn: null,
        listing: 'file',
        cadenceMs: 30 * 24 * HOUR,
        latencyMs: 10 * 24 * HOUR,
        attribution: 'NOAA Physical Sciences Laboratory',
    },
];

const awc = (id: string, label: string, cadenceMs: number, latencyMs: number): DataSourceEntry => ({
    id,
    label,
    kind: 'aviation',
    provider: 'NOAA Aviation Weather Center',
    origin: 'https://aviationweather.gov/api/data',
    history: false,
    archiveStart: null,
    archiveEnd: null,
    corsVerifiedOn: null,
    listing: 'query',
    cadenceMs,
    latencyMs,
    attribution: 'NOAA Aviation Weather Center',
});

/**
 * Aviation hazards from AWC's data API, which keeps recent products only. TAFs are issued every six hours
 * and amended between; SIGMETs and AIRMETs when a hazard starts or changes; G-AIRMETs every six hours as
 * snapshots three hours apart. AWC was not checked for CORS.
 */
export const AVIATION_SOURCES: readonly DataSourceEntry[] = [
    awc('awc-taf', 'TAF (Aviation Weather Center)', 6 * HOUR, 10 * MIN),
    awc('awc-pirep', 'PIREP (Aviation Weather Center)', 5 * MIN, 5 * MIN),
    awc('awc-airsigmet', 'SIGMET and AIRMET (Aviation Weather Center)', HOUR, 5 * MIN),
    awc('awc-isigmet', 'International SIGMET (Aviation Weather Center)', HOUR, 10 * MIN),
    awc('awc-gairmet', 'G-AIRMET (Aviation Weather Center)', 3 * HOUR, 15 * MIN),
];
