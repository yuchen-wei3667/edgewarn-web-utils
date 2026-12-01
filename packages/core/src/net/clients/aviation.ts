import { request } from './shared.ts';
import type { ClientConfig } from './shared.ts';
import { M_PER_FT, ceilingOf, maxSkyCover } from './surface-obs.ts';
import type { CloudLayer, SkyCover } from './surface-obs.ts';

/**
 * Aviation hazards from the Aviation Weather Center's data API (`/api/data/<product>?format=json`): TAFs,
 * pilot reports, domestic SIGMETs and AIRMETs, international SIGMETs and G-AIRMETs. The API keeps recent
 * products only. Its JSON is loose about types (times come as epoch seconds or ISO strings, numbers
 * sometimes as strings), so every field is read leniently and anything unreadable becomes null. AWC was
 * not checked for CORS, so hosts pass a proxy as `baseUrl` or a fetch that rewrites the URL.
 */

export const AWC_BASE_URL = 'https://aviationweather.gov';

export type AwcProduct = 'taf' | 'pirep' | 'airsigmet' | 'isigmet' | 'gairmet';

export interface AwcConfig extends ClientConfig {
    /** Site root or a proxy for it; defaults to {@link AWC_BASE_URL}. */
    baseUrl?: string;
}

/** `[minLat, minLon, maxLat, maxLon]`, the order the API's `bbox` takes. */
export type AwcBox = readonly [number, number, number, number];

/** Lon/lat pairs, as GeoJSON writes them. */
export type LonLat = [number, number];

export type FlightCategory = 'VFR' | 'MVFR' | 'IFR' | 'LIFR';

/* ------------------------------------------------------------------ reading helpers */

function num(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string' || v.trim() === '') return null;
    const n = Number(v.trim().replace(/\+$/, ''));
    return Number.isFinite(n) ? n : null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** Epoch ms from epoch seconds (a number or digits) or an ISO string. */
function time(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v * 1000 : null;
    if (typeof v !== 'string' || v.trim() === '') return null;
    if (/^\d{9,11}$/.test(v.trim())) return Number(v) * 1000;
    const ms = Date.parse(v.trim().replace(' ', 'T').replace(/(\d)$/, '$1Z'));
    return Number.isFinite(ms) ? ms : null;
}

const rows = (json: unknown): Record<string, unknown>[] =>
    Array.isArray(json) ? json.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : [];

/** A `{lat, lon}` list, or a list of such lists for a multi-part area, as lon/lat rings. */
function rings(coords: unknown): LonLat[][] {
    if (!Array.isArray(coords) || coords.length === 0) return [];
    const ring = (list: unknown[]): LonLat[] =>
        list.flatMap((c) => {
            const p = c as { lat?: unknown; lon?: unknown } | null;
            const lat = num(p?.lat);
            const lon = num(p?.lon);
            return lat === null || lon === null ? [] : [[lon, lat] as LonLat];
        });
    if (Array.isArray(coords[0]))
        return coords.map((part) => ring(part as unknown[])).filter((r) => r.length > 0);
    const one = ring(coords);
    return one.length ? [one] : [];
}

/** Statute miles from the API's visibility (`6+` reads as 6). */
const visibilitySm = (v: unknown): number | null => num(v);

/** The FAA flight category of a ceiling and visibility; null when both are unknown. */
export function flightCategory(ceilingFt: number | null, visibilitySm: number | null): FlightCategory | null {
    if (ceilingFt === null && visibilitySm === null) return null;
    const c = ceilingFt ?? Infinity;
    const v = visibilitySm ?? Infinity;
    if (c < 500 || v < 1) return 'LIFR';
    if (c < 1000 || v < 3) return 'IFR';
    if (c <= 3000 || v <= 5) return 'MVFR';
    return 'VFR';
}

/* ------------------------------------------------------------------ URLs */

const DATE_PARAM = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function box(b: AwcBox): string {
    const [s, w, n, e] = b;
    if (![s, w, n, e].every(Number.isFinite) || s > n || s < -90 || n > 90)
        throw new RangeError('Box must be [minLat, minLon, maxLat, maxLon]');
    return b.map((x) => String(Math.round(x * 1000) / 1000)).join(',');
}

/** The API URL of a product with its query, always asking for JSON. */
export function awcUrl(
    product: AwcProduct,
    params: Record<string, string | number | undefined> = {},
    baseUrl = AWC_BASE_URL,
): string {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
    q.set('format', 'json');
    return `${baseUrl}/api/data/${product}?${q.toString()}`;
}

const STATION = /^[A-Z0-9]{3,4}$/;

export interface TafQuery {
    /** ICAO ids (`KOKC`); or `bbox`. */
    ids?: readonly string[];
    bbox?: AwcBox;
    /** Forecasts valid (or issued, with `byIssue`) at this time instead of the newest. */
    atMs?: number;
    byIssue?: boolean;
}

export function tafUrl(query: TafQuery, baseUrl = AWC_BASE_URL): string {
    const ids = query.ids?.map((id) => id.toUpperCase());
    if (ids?.some((id) => !STATION.test(id))) throw new RangeError('TAF ids are ICAO station ids');
    if (!ids?.length && !query.bbox) throw new RangeError('A TAF query needs ids or a box');
    return awcUrl(
        'taf',
        {
            ids: ids?.join(','),
            bbox: query.bbox ? box(query.bbox) : undefined,
            date: query.atMs === undefined ? undefined : DATE_PARAM(query.atMs),
            time: query.atMs === undefined ? undefined : query.byIssue ? 'issue' : 'valid',
        },
        baseUrl,
    );
}

export interface PirepQuery {
    bbox?: AwcBox;
    /** Hours back from now (or from `atMs`). */
    ageHours?: number;
    atMs?: number;
    /** Reports within `distanceNm` of this station. */
    id?: string;
    distanceNm?: number;
    /** Flight level (hundreds of feet) the reports must be near. */
    level?: number;
}

export function pirepUrl(query: PirepQuery = {}, baseUrl = AWC_BASE_URL): string {
    if (query.id !== undefined && !STATION.test(query.id.toUpperCase()))
        throw new RangeError('Not a station id');
    return awcUrl(
        'pirep',
        {
            bbox: query.bbox ? box(query.bbox) : undefined,
            age: query.ageHours,
            date: query.atMs === undefined ? undefined : DATE_PARAM(query.atMs),
            id: query.id?.toUpperCase(),
            distance: query.distanceNm,
            level: query.level,
        },
        baseUrl,
    );
}

export interface HazardQuery {
    /** The API's hazard filter (`conv`, `turb`, `ice`, `ifr`...). */
    hazard?: string;
    /** Flight level (hundreds of feet) the hazards must cover. */
    level?: number;
    atMs?: number;
}

const HAZARD = /^[a-z_]{2,12}$/i;

function hazardParams(query: HazardQuery) {
    if (query.hazard !== undefined && !HAZARD.test(query.hazard)) throw new RangeError('Not a hazard name');
    return {
        hazard: query.hazard?.toLowerCase(),
        level: query.level,
        date: query.atMs === undefined ? undefined : DATE_PARAM(query.atMs),
    };
}

export const airSigmetUrl = (query: HazardQuery = {}, baseUrl = AWC_BASE_URL): string =>
    awcUrl('airsigmet', hazardParams(query), baseUrl);
export const isigmetUrl = (query: HazardQuery = {}, baseUrl = AWC_BASE_URL): string =>
    awcUrl('isigmet', hazardParams(query), baseUrl);

export interface GAirmetQuery extends HazardQuery {
    /** `sierra` (IFR, mountain obscuration), `tango` (turbulence, wind, LLWS) or `zulu` (icing, freezing level). */
    type?: 'sierra' | 'tango' | 'zulu';
}

export const gAirmetUrl = (query: GAirmetQuery = {}, baseUrl = AWC_BASE_URL): string =>
    awcUrl('gairmet', { ...hazardParams(query), type: query.type }, baseUrl);

/* ------------------------------------------------------------------ TAF */

export interface TafCloud {
    cover: string;
    baseFt: number | null;
    /** `CB` or `TCU` when the layer names one. */
    type: string | null;
}

export interface TafPeriod {
    fromMs: number;
    toMs: number;
    /** When a BECMG change is complete. */
    becomingMs: number | null;
    /** `FM`, `BECMG`, `TEMPO` or `PROB`; null for the opening period. */
    change: string | null;
    probability: number | null;
    /** Null for variable or calm wind. */
    windDirDeg: number | null;
    variableWind: boolean;
    windSpeedKt: number | null;
    gustKt: number | null;
    windShear: { heightFt: number; dirDeg: number | null; speedKt: number | null } | null;
    visibilitySm: number | null;
    /** True for `P6SM`, more than the number says. */
    visibilityPlus: boolean;
    verticalVisibilityFt: number | null;
    weather: string | null;
    clouds: TafCloud[];
    ceilingFt: number | null;
    category: FlightCategory | null;
}

export interface Taf {
    station: string;
    name: string | null;
    lat: number | null;
    lon: number | null;
    issueTimeMs: number | null;
    validFromMs: number | null;
    validToMs: number | null;
    raw: string;
    periods: TafPeriod[];
}

const COVERS = new Set<SkyCover>(['CLR', 'FEW', 'SCT', 'BKN', 'OVC', 'VV']);

function tafPeriod(f: Record<string, unknown>): TafPeriod | null {
    const fromMs = time(f.timeFrom);
    const toMs = time(f.timeTo);
    if (fromMs === null || toMs === null) return null;
    const clouds: TafCloud[] = (Array.isArray(f.clouds) ? f.clouds : []).flatMap((c: unknown) => {
        const layer = c as { cover?: unknown; base?: unknown; type?: unknown } | null;
        const cover = str(layer?.cover);
        return cover ? [{ cover, baseFt: num(layer?.base), type: str(layer?.type) }] : [];
    });
    const verticalVisibilityFt = num(f.vertVis);
    const layers: CloudLayer[] = clouds.flatMap((c) => {
        const cover = (
            c.cover === 'SKC' || c.cover === 'NSC' || c.cover === 'NCD' ? 'CLR' : c.cover
        ) as SkyCover;
        return COVERS.has(cover) ? [{ cover, baseM: c.baseFt === null ? null : c.baseFt * M_PER_FT }] : [];
    });
    if (verticalVisibilityFt !== null) layers.push({ cover: 'VV', baseM: verticalVisibilityFt * M_PER_FT });
    const ceilingM = ceilingOf(layers);
    const ceilingFt = ceilingM === null ? null : Math.round(ceilingM / M_PER_FT);
    const wdirRaw = f.wdir;
    const variableWind = typeof wdirRaw === 'string' && wdirRaw.trim().toUpperCase() === 'VRB';
    const speed = num(f.wspd);
    const vis = visibilitySm(f.visib);
    const shearHeight = num(f.wshearHgt);
    return {
        fromMs,
        toMs,
        becomingMs: time(f.timeBec),
        change: str(f.fcstChange),
        probability: num(f.probability),
        windDirDeg: variableWind || speed === 0 ? null : num(wdirRaw),
        variableWind,
        windSpeedKt: speed,
        gustKt: num(f.wgst),
        windShear:
            shearHeight === null
                ? null
                : { heightFt: shearHeight * 100, dirDeg: num(f.wshearDir), speedKt: num(f.wshearSpd) },
        visibilitySm: vis,
        visibilityPlus: typeof f.visib === 'string' && f.visib.trim().endsWith('+'),
        verticalVisibilityFt,
        weather: str(f.wxString),
        clouds,
        ceilingFt,
        category: flightCategory(ceilingFt ?? (maxSkyCover(layers) ? Infinity : null), vis),
    };
}

/** TAFs of a `/api/data/taf` JSON answer, each with its periods in order. */
export function parseTafs(json: unknown): Taf[] {
    return rows(json).flatMap((r) => {
        const station = str(r.icaoId);
        const raw = str(r.rawTAF);
        if (!station || !raw) return [];
        const periods = (Array.isArray(r.fcsts) ? r.fcsts : [])
            .map((f: unknown) =>
                f && typeof f === 'object' ? tafPeriod(f as Record<string, unknown>) : null,
            )
            .filter((p): p is TafPeriod => p !== null);
        return [
            {
                station,
                name: str(r.name),
                lat: num(r.lat),
                lon: num(r.lon),
                issueTimeMs: time(r.issueTime),
                validFromMs: time(r.validTimeFrom),
                validToMs: time(r.validTimeTo),
                raw,
                periods,
            },
        ];
    });
}

/**
 * The conditions a TAF forecasts at a time: the latest `FM` or opening period holding it, with any `BECMG`
 * change begun by then applied over it. `TEMPO` and `PROB` groups are returned beside it, not merged.
 */
export function tafAt(taf: Taf, timeMs: number): { prevailing: TafPeriod | null; temporary: TafPeriod[] } {
    const holds = (p: TafPeriod) => p.fromMs <= timeMs && timeMs < p.toMs;
    let prevailing: TafPeriod | null = null;
    for (const p of taf.periods) {
        if ((p.change === null || p.change === 'FM') && holds(p)) prevailing = p;
        else if (p.change === 'BECMG' && p.fromMs <= timeMs && prevailing) {
            prevailing = {
                ...prevailing,
                ...Object.fromEntries(
                    Object.entries(p).filter(
                        ([k, v]) =>
                            v !== null &&
                            !['fromMs', 'toMs', 'change'].includes(k) &&
                            !(Array.isArray(v) && v.length === 0),
                    ),
                ),
            } as TafPeriod;
        }
    }
    return {
        prevailing,
        temporary: taf.periods.filter((p) => (p.change === 'TEMPO' || p.change === 'PROB') && holds(p)),
    };
}

/* ------------------------------------------------------------------ PIREP */

export interface PirepLayer {
    /** `LGT`, `MOD`, `SEV`, `LGT-MOD`, `NEG`... as reported. */
    intensity: string;
    type: string | null;
    frequency: string | null;
    baseFt: number | null;
    topFt: number | null;
}

export interface Pirep {
    timeMs: number;
    receiptTimeMs: number | null;
    /** Station the report was filed near. */
    station: string | null;
    aircraft: string | null;
    lat: number;
    lon: number;
    /** Null when the report gives `DURD`, `DURC` or `UNKN`. */
    altitudeFt: number | null;
    urgent: boolean;
    /** `AIREP` for reports from oceanic routes. */
    kind: string | null;
    turbulence: PirepLayer[];
    icing: PirepLayer[];
    tempC: number | null;
    windDirDeg: number | null;
    windSpeedKt: number | null;
    visibilitySm: number | null;
    weather: string | null;
    raw: string;
}

function pirepLayers(r: Record<string, unknown>, prefix: 'tb' | 'icg'): PirepLayer[] {
    const out: PirepLayer[] = [];
    for (let k = 1; k <= 2; k++) {
        const intensity = str(r[`${prefix}Int${k}`]);
        if (!intensity) continue;
        const hundreds = (v: unknown) => {
            const n = num(v);
            return n === null ? null : n * 100;
        };
        out.push({
            intensity,
            type: str(r[`${prefix}Type${k}`]),
            frequency: str(r[`${prefix}Freq${k}`]),
            baseFt: hundreds(r[`${prefix}Bas${k}`]),
            topFt: hundreds(r[`${prefix}Top${k}`]),
        });
    }
    return out;
}

/** Reports of a `/api/data/pirep` JSON answer; one without a time or position is skipped. */
export function parsePireps(json: unknown): Pirep[] {
    return rows(json).flatMap((r) => {
        const timeMs = time(r.obsTime);
        const lat = num(r.lat);
        const lon = num(r.lon);
        if (timeMs === null || lat === null || lon === null) return [];
        const level = num(r.fltLvl);
        const kind = str(r.pirepType);
        const raw = str(r.rawOb) ?? '';
        return [
            {
                timeMs,
                receiptTimeMs: time(r.receiptTime),
                station: str(r.icaoId),
                aircraft: str(r.acType),
                lat,
                lon,
                altitudeFt: level === null ? null : level * 100,
                urgent: /urgent/i.test(kind ?? '') || /\bUUA\b/.test(raw),
                kind,
                turbulence: pirepLayers(r, 'tb'),
                icing: pirepLayers(r, 'icg'),
                tempC: num(r.temp),
                windDirDeg: num(r.wdir),
                windSpeedKt: num(r.wspd),
                visibilitySm: visibilitySm(r.visib),
                weather: str(r.wxString),
                raw,
            },
        ];
    });
}

/* ------------------------------------------------------------------ SIGMETs and AIRMETs */

/** A domestic SIGMET, convective SIGMET, AIRMET or outlook. */
export interface AirSigmet {
    /** `SIGMET`, `AIRMET` or `OUTLOOK`. */
    type: string;
    /** `CONVECTIVE`, `TURB`, `ICE`, `IFR`, `MTN OBSCN`, `ASH`... */
    hazard: string;
    /** Series id (`46E`) or alpha character. */
    series: string | null;
    issuer: string | null;
    severity: number | null;
    validFromMs: number;
    validToMs: number;
    baseFt: number | null;
    topFt: number | null;
    movementDirDeg: number | null;
    movementSpeedKt: number | null;
    /** Lon/lat rings; a line or point hazard has one short ring. */
    rings: LonLat[][];
    raw: string;
}

const minOf = (...v: (number | null)[]) => {
    const n = v.filter((x): x is number => x !== null);
    return n.length ? Math.min(...n) : null;
};
const maxOf = (...v: (number | null)[]) => {
    const n = v.filter((x): x is number => x !== null);
    return n.length ? Math.max(...n) : null;
};

export function parseAirSigmets(json: unknown): AirSigmet[] {
    return rows(json).flatMap((r) => {
        const validFromMs = time(r.validTimeFrom);
        const validToMs = time(r.validTimeTo);
        const type = str(r.airSigmetType);
        if (validFromMs === null || validToMs === null || !type) return [];
        return [
            {
                type,
                hazard: str(r.hazard) ?? 'UNKNOWN',
                series: str(r.seriesId) ?? str(r.alphaChar),
                issuer: str(r.icaoId),
                severity: num(r.severity),
                validFromMs,
                validToMs,
                baseFt: minOf(num(r.altitudeLow1), num(r.altitudeLow2)),
                topFt: maxOf(num(r.altitudeHi1), num(r.altitudeHi2)),
                movementDirDeg: num(r.movementDir),
                movementSpeedKt: num(r.movementSpd),
                rings: rings(r.coords),
                raw: str(r.rawAirSigmet) ?? '',
            },
        ];
    });
}

/** An international SIGMET, by flight information region. */
export interface InternationalSigmet {
    fir: string | null;
    firName: string | null;
    issuer: string | null;
    series: string | null;
    /** `TS`, `TURB`, `ICE`, `VA`, `TC`, `MTW`... */
    hazard: string;
    /** `EMBD`, `SEV`, a volcano's name... as written. */
    qualifier: string | null;
    validFromMs: number;
    validToMs: number;
    baseFt: number | null;
    topFt: number | null;
    /** `AREA`, `AREAS`, `LINE` or `POINT`. */
    geometry: string | null;
    rings: LonLat[][];
    /** Compass direction of movement (`SE`) as written. */
    movementDir: string | null;
    movementSpeedKt: number | null;
    /** `INTSF`, `WKN` or `NC`. */
    change: string | null;
    raw: string;
}

export function parseInternationalSigmets(json: unknown): InternationalSigmet[] {
    return rows(json).flatMap((r) => {
        const validFromMs = time(r.validTimeFrom);
        const validToMs = time(r.validTimeTo);
        if (validFromMs === null || validToMs === null) return [];
        return [
            {
                fir: str(r.firId),
                firName: str(r.firName),
                issuer: str(r.icaoId),
                series: str(r.seriesId),
                hazard: str(r.hazard) ?? 'UNKNOWN',
                qualifier: str(r.qualifier),
                validFromMs,
                validToMs,
                baseFt: num(r.base),
                topFt: num(r.top),
                geometry: str(r.geom),
                rings: rings(r.coords),
                movementDir: str(typeof r.dir === 'number' ? String(r.dir) : r.dir),
                movementSpeedKt: num(r.spd),
                change: str(r.chng),
                raw: str(r.rawSigmet) ?? '',
            },
        ];
    });
}

/** A G-AIRMET snapshot: one hazard area or line at one forecast hour. */
export interface GAirmet {
    /** `SIERRA`, `TANGO` or `ZULU`. */
    product: string | null;
    /** `TURB-HI`, `TURB-LO`, `ICE`, `IFR`, `MT_OBSC`, `SFC_WND`, `LLWS`, `FZLVL`, `M_FZLVL`. */
    hazard: string;
    tag: string | null;
    forecastHour: number | null;
    validTimeMs: number;
    issueTimeMs: number | null;
    expireTimeMs: number | null;
    /** `AREA` or `LINE`. */
    geometry: string | null;
    points: LonLat[];
    /** Feet; null where the bound is the freezing level or absent. */
    baseFt: number | null;
    topFt: number | null;
    baseIsFreezingLevel: boolean;
    topIsFreezingLevel: boolean;
    /** A freezing-level contour's height. */
    levelFt: number | null;
    dueTo: string | null;
    severity: string | null;
}

/** Hundreds of feet (`220`, `040`), or null for `FZL`, `SFC` handled as 0. */
function flightLevelFt(v: unknown): number | null {
    if (typeof v === 'string' && v.trim().toUpperCase() === 'SFC') return 0;
    const n = num(v);
    return n === null ? null : n * 100;
}

const isFzl = (v: unknown) => typeof v === 'string' && /^FZL/i.test(v.trim());

export function parseGAirmets(json: unknown): GAirmet[] {
    return rows(json).flatMap((r) => {
        const validTimeMs = time(r.validTime);
        const hazard = str(r.hazard);
        if (validTimeMs === null || !hazard) return [];
        return [
            {
                product: str(r.product),
                hazard,
                tag: str(r.tag),
                forecastHour: num(r.forecastHour),
                validTimeMs,
                issueTimeMs: time(r.issueTime),
                expireTimeMs: time(r.expireTime),
                geometry: str(r.geometryType),
                points: rings(r.coords)[0] ?? [],
                baseFt: flightLevelFt(r.base),
                topFt: flightLevelFt(r.top),
                baseIsFreezingLevel: isFzl(r.base),
                topIsFreezingLevel: isFzl(r.top),
                levelFt: flightLevelFt(r.level),
                dueTo: str(r.due_to),
                severity: str(typeof r.severity === 'number' ? String(r.severity) : r.severity),
            },
        ];
    });
}

/* ------------------------------------------------------------------ fetching */

async function json(config: AwcConfig, url: string, what: string, signal?: AbortSignal): Promise<unknown> {
    const response = await request(config, url, { signal, headers: { Accept: 'application/json' } });
    // The API answers 204 when nothing matches.
    if (response.status === 204) return [];
    if (!response.ok) throw new Error(`AWC ${what} request failed: HTTP ${response.status}`);
    const text = await response.text();
    return text.trim() === '' ? [] : JSON.parse(text);
}

export async function fetchTafs(
    query: TafQuery,
    config: AwcConfig = {},
    signal?: AbortSignal,
): Promise<Taf[]> {
    return parseTafs(await json(config, tafUrl(query, config.baseUrl), 'TAF', signal));
}

export async function fetchPireps(
    query: PirepQuery = {},
    config: AwcConfig = {},
    signal?: AbortSignal,
): Promise<Pirep[]> {
    return parsePireps(await json(config, pirepUrl(query, config.baseUrl), 'PIREP', signal)).sort(
        (a, b) => a.timeMs - b.timeMs,
    );
}

export async function fetchAirSigmets(
    query: HazardQuery = {},
    config: AwcConfig = {},
    signal?: AbortSignal,
): Promise<AirSigmet[]> {
    return parseAirSigmets(await json(config, airSigmetUrl(query, config.baseUrl), 'SIGMET', signal));
}

export async function fetchInternationalSigmets(
    query: HazardQuery = {},
    config: AwcConfig = {},
    signal?: AbortSignal,
): Promise<InternationalSigmet[]> {
    return parseInternationalSigmets(
        await json(config, isigmetUrl(query, config.baseUrl), 'international SIGMET', signal),
    );
}

export async function fetchGAirmets(
    query: GAirmetQuery = {},
    config: AwcConfig = {},
    signal?: AbortSignal,
): Promise<GAirmet[]> {
    return parseGAirmets(await json(config, gAirmetUrl(query, config.baseUrl), 'G-AIRMET', signal));
}

/** Whether a SIGMET, AIRMET or G-AIRMET snapshot holds at `timeMs` (a snapshot holds for 90 minutes around its time). */
export function hazardValidAt(h: AirSigmet | InternationalSigmet | GAirmet, timeMs: number): boolean {
    if ('validTimeMs' in h) return Math.abs(timeMs - h.validTimeMs) <= 90 * 60_000;
    return h.validFromMs <= timeMs && timeMs < h.validToMs;
}
