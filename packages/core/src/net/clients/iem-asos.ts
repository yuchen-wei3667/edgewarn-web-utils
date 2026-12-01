import { csvRecords } from './csv-rows.ts';
import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';
import { HPA_PER_INHG, M_PER_FT, M_PER_MI, MM_PER_IN, ceilingOf, maxSkyCover } from './surface-obs.ts';
import type { CloudLayer, SkyCover, SurfaceOb } from './surface-obs.ts';
import type { TimeRange } from '../../time/listing.ts';

/**
 * The Iowa Environmental Mesonet's ASOS/AWOS archive: every METAR and SPECI a station sent, decades
 * back, asked by station and time range from `/cgi-bin/request/asos.py` as CSV, and the station lists
 * of each network as GeoJSON. IEM was not checked for CORS, so hosts pass a proxy as `baseUrl`.
 */

export const IEM_BASE_URL = 'https://mesonet.agron.iastate.edu';
/** Longest range one request asks for. */
export const IEM_ASOS_MAX_DAYS = 31;

export interface IemConfig extends ClientConfig {
    /** Site root or a proxy for it; defaults to {@link IEM_BASE_URL}. */
    baseUrl?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * URL of one station's reports inside `range` (UTC, every column, with coordinates). `station` is the
 * id IEM uses: the FAA id for US airports (`OKC`), the ICAO id elsewhere.
 */
export function iemAsosUrl(station: string, range: TimeRange, baseUrl = IEM_BASE_URL): string {
    if (!/^[A-Z0-9]{3,5}$/.test(station)) throw new RangeError(`Not an ASOS station id: ${station}`);
    if (!(range.endMs >= range.startMs)) throw new RangeError('Time range ends before it starts');
    if (range.endMs - range.startMs > IEM_ASOS_MAX_DAYS * 86_400_000)
        throw new RangeError(`ASOS range spans more than ${IEM_ASOS_MAX_DAYS} days`);
    const a = new Date(range.startMs);
    // The service's end time is exclusive; ask for the minute after.
    const b = new Date(range.endMs + 60_000);
    const q = new URLSearchParams({
        station,
        data: 'all',
        tz: 'Etc/UTC',
        format: 'comma',
        latlon: 'yes',
        year1: String(a.getUTCFullYear()),
        month1: pad(a.getUTCMonth() + 1),
        day1: pad(a.getUTCDate()),
        hour1: pad(a.getUTCHours()),
        minute1: pad(a.getUTCMinutes()),
        year2: String(b.getUTCFullYear()),
        month2: pad(b.getUTCMonth() + 1),
        day2: pad(b.getUTCDate()),
        hour2: pad(b.getUTCHours()),
        minute2: pad(b.getUTCMinutes()),
    });
    return `${baseUrl}/cgi-bin/request/asos.py?${q.toString()}`;
}

/** A number, or null for IEM's `M` and blanks; a trace (`T`) reads as 0. */
function value(raw: string | undefined): number | null {
    const t = raw?.trim() ?? '';
    if (t === 'T') return 0;
    if (t === '' || t === 'M') return null;
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
}

const scaled = (raw: string | undefined, k: number, digits = 1) => {
    const v = value(raw);
    return v === null ? null : Math.round(v * k * 10 ** digits) / 10 ** digits;
};

/** °F to °C, to a tenth. */
const celsius = (raw: string | undefined) => {
    const f = value(raw);
    return f === null ? null : Math.round((f - 32) * (50 / 9)) / 10;
};

const COVERS = new Set<SkyCover>(['CLR', 'FEW', 'SCT', 'BKN', 'OVC', 'VV']);

function layers(row: Record<string, string>): CloudLayer[] {
    const out: CloudLayer[] = [];
    for (let k = 1; k <= 4; k++) {
        const raw = (row[`skyc${k}`] ?? '').trim();
        const cover = (raw === 'SKC' || raw === 'NCD' || raw === 'NSC' ? 'CLR' : raw) as SkyCover;
        if (!COVERS.has(cover)) continue;
        out.push({ cover, baseM: cover === 'CLR' ? null : scaled(row[`skyl${k}`], M_PER_FT, 0) });
    }
    return out;
}

/** Every row of an `asos.py` CSV answer, in its order. Columns are found by name. */
export function parseIemAsosCsv(text: string): SurfaceOb[] {
    const out: SurfaceOb[] = [];
    for (const row of csvRecords(text)) {
        const valid = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec((row.valid ?? '').trim());
        const timeMs = valid ? Date.parse(`${valid[1]}T${valid[2]}:00Z`) : Number.NaN;
        if (!row.station || !Number.isFinite(timeMs)) continue;
        const clouds = layers(row);
        const speed = value(row.sknt);
        const dir = value(row.drct);
        const metar = (row.metar ?? '').trim();
        const wx = (row.wxcodes ?? '').trim();
        out.push({
            station: row.station.trim(),
            timeMs,
            lat: value(row.lat),
            lon: value(row.lon),
            elevationM: value(row.elevation),
            // The archive does not mark specials; a report reads as one only when its text says so.
            reportType: /^SPECI\b/.test(metar) ? 'SPECI' : metar ? 'METAR' : null,
            tempC: celsius(row.tmpf),
            dewpointC: celsius(row.dwpf),
            windDirDeg: speed === 0 || dir === null ? null : dir,
            windSpeedKt: speed,
            gustKt: value(row.gust),
            visibilityM: scaled(row.vsby, M_PER_MI, 0),
            ceilingM: ceilingOf(clouds),
            skyCover: maxSkyCover(clouds),
            clouds,
            mslpHpa: value(row.mslp),
            altimeterHpa: scaled(row.alti, HPA_PER_INHG, 1),
            precip1hMm: scaled(row.p01i, MM_PER_IN, 1),
            weather: wx && wx !== 'M' ? wx : null,
            metar: metar && metar !== 'M' ? metar : null,
        });
    }
    return out;
}

/** One station's reports inside `range`, oldest first. */
export async function fetchIemAsos(
    station: string,
    range: TimeRange,
    config: IemConfig = {},
    signal?: AbortSignal,
): Promise<SurfaceOb[]> {
    const response = await request(config, iemAsosUrl(station, range, config.baseUrl), { signal });
    if (!response.ok) throw new Error(`IEM ASOS request failed: HTTP ${response.status}`);
    const text = await response.text();
    if (/^ERROR/.test(text)) throw new Error(`IEM ASOS request failed: ${text.split('\n')[0]}`);
    return parseIemAsosCsv(text)
        .filter((o) => o.timeMs >= range.startMs && o.timeMs <= range.endMs)
        .sort((a, b) => a.timeMs - b.timeMs);
}

/** A station of an IEM network (`OK_ASOS`, `IA_ASOS`, `KS_RWIS`...). */
export interface IemStation {
    /** IEM's id (`OKC`). */
    id: string;
    name: string;
    network: string;
    lat: number;
    lon: number;
    elevationM: number | null;
    state: string | null;
    wfo: string | null;
    tzname: string | null;
    /** First and last day of the station's archive, `YYYY-MM-DD`; `archiveEnd` null while it reports. */
    archiveBegin: string | null;
    archiveEnd: string | null;
    online: boolean;
}

export const iemNetworkUrl = (network: string, baseUrl = IEM_BASE_URL): string => {
    if (!/^[A-Z0-9_]+$/.test(network)) throw new RangeError(`Not an IEM network id: ${network}`);
    return `${baseUrl}/geojson/network/${network}.geojson`;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Stations of a network GeoJSON answer; features without a point are skipped. */
export function parseIemNetwork(json: unknown): IemStation[] {
    const features = (json as { features?: unknown[] } | null)?.features;
    if (!Array.isArray(features)) return [];
    const out: IemStation[] = [];
    for (const f of features as {
        id?: unknown;
        properties?: Record<string, unknown>;
        geometry?: { coordinates?: unknown };
    }[]) {
        const p = f?.properties ?? {};
        const c = f?.geometry?.coordinates;
        const id = str(f?.id) ?? str(p.sid);
        if (!id || !Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'number') continue;
        out.push({
            id,
            name: str(p.sname) ?? id,
            network: str(p.network) ?? '',
            lon: c[0],
            lat: c[1],
            elevationM: typeof p.elevation === 'number' ? p.elevation : null,
            state: str(p.state),
            wfo: str(p.wfo),
            tzname: str(p.tzname),
            archiveBegin: str(p.archive_begin),
            archiveEnd: str(p.archive_end),
            online: p.online === true,
        });
    }
    return out;
}

export async function fetchIemNetwork(
    network: string,
    config: IemConfig = {},
    signal?: AbortSignal,
): Promise<IemStation[]> {
    const response = await request(config, iemNetworkUrl(network, config.baseUrl), { signal });
    if (!response.ok) throw new Error(`IEM network request failed: HTTP ${response.status}`);
    return parseIemNetwork(await response.json());
}
