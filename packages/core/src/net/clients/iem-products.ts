import { normalizeNullableString, normalizeNumber, normalizeString } from '../normalize.ts';
import { request } from './shared.ts';
import { IEM_BASE_URL } from './iem-asos.ts';
import type { IemConfig } from './iem-asos.ts';
import type { TimeRange } from '../../time/listing.ts';

/**
 * The Iowa Environmental Mesonet's product archives: storm-based warning polygons (`/geojson/sbw.py`),
 * SPC mesoscale discussions and convective outlooks at a point (`/json/spcmcd.py`, `/json/spcoutlook.py`)
 * and the text of any NWS product by AWIPS id (`/cgi-bin/afos/retrieve.py`). The answer shapes were read
 * from the services; the query parameters follow IEM's documentation and were not checked against the
 * live site, so a host that sees them refused should look there first.
 */

/** IEM's times: ISO with or without seconds, `YYYY-MM-DD HH:MM` or `YYYYMMDDHHMM`, all UTC. */
export function parseIemTime(raw: unknown): number | null {
    const t = normalizeString(raw);
    const m =
        /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z?$/.exec(t) ??
        /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})()$/.exec(t);
    if (!m) return null;
    const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0);
    return Number.isFinite(ms) ? ms : null;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const flag = (v: unknown) => v === true || v === 1 || v === '1' || v === 't' || v === 'true';

async function getJson(
    config: IemConfig,
    url: string,
    label: string,
    signal?: AbortSignal,
): Promise<unknown> {
    const response = await request(config, url, { signal });
    if (!response.ok) throw new Error(`IEM ${label} request failed: HTTP ${response.status}`);
    return response.json();
}

// ---- Storm-based warnings ----

/** One storm-based warning polygon (a VTEC event's polygon as issued or updated). */
export interface StormBasedWarning {
    /** IEM's id, `TAE.TO.W.0055.2026-11-29T23:32:00Z`. */
    id: string;
    /** `OUN.TO.W.0055.2024`: the VTEC event this polygon belongs to. */
    eventKey: string;
    wfo: string;
    /** VTEC phenomenon (`TO`, `SV`, `FF`, `MA`...) and significance (`W`, `A`...). */
    phenomena: string;
    significance: string;
    eventId: number;
    year: number;
    /** VTEC action of this polygon (`NEW`, `CON`, `EXT`, `CAN`, `EXP`...). */
    status: string;
    /** Name IEM gives the phenomenon and significance (`Tornado Warning`), when it sends one. */
    name: string | null;
    productId: string | null;
    issuedMs: number | null;
    expiresMs: number | null;
    /** When this polygon took and lost effect. */
    polygonBeginMs: number | null;
    polygonEndMs: number | null;
    isEmergency: boolean;
    isPds: boolean;
    /** Impact tags as issued; null where the product carries none. */
    tags: {
        windKt: number | null;
        hailIn: number | null;
        tornado: string | null;
        damage: string | null;
        windThreat: string | null;
        hailThreat: string | null;
        floodDamage: string | null;
        squall: string | null;
        waterspout: string | null;
    };
    /** Product page on IEM, when given. */
    href: string | null;
    /** MultiPolygon rings, `[lon, lat]`. */
    coordinates: number[][][][];
}

/** Polygons in effect at one moment, or issued over a range. */
export type IemWarningQuery = { validAtMs: number } | TimeRange;

export function iemWarningsUrl(query: IemWarningQuery, baseUrl = IEM_BASE_URL): string {
    const q = new URLSearchParams();
    if ('validAtMs' in query) q.set('ts', iso(query.validAtMs));
    else {
        if (!(query.endMs >= query.startMs)) throw new RangeError('Time range ends before it starts');
        q.set('sts', iso(query.startMs));
        q.set('ets', iso(query.endMs));
    }
    return `${baseUrl}/geojson/sbw.py?${q.toString()}`;
}

function multiPolygon(geometry: unknown): number[][][][] | null {
    const g = geometry as { type?: unknown; coordinates?: unknown } | null;
    if (!g || !Array.isArray(g.coordinates)) return null;
    if (g.type === 'MultiPolygon') return g.coordinates as number[][][][];
    if (g.type === 'Polygon') return [g.coordinates as number[][][]];
    return null;
}

const tagText = (v: unknown) => {
    const s = normalizeNullableString(v);
    return s === null || s === 'None' ? null : s;
};

/** Polygons of an `sbw.py` answer; features without a polygon or VTEC fields are skipped. */
export function parseIemWarnings(json: unknown): StormBasedWarning[] {
    const features = (json as { features?: unknown } | null)?.features;
    if (!Array.isArray(features)) return [];
    const out: StormBasedWarning[] = [];
    for (const f of features as {
        id?: unknown;
        properties?: Record<string, unknown>;
        geometry?: unknown;
    }[]) {
        const p = f?.properties ?? {};
        const coordinates = multiPolygon(f?.geometry);
        const wfo = normalizeString(p.wfo);
        const phenomena = normalizeString(p.phenomena);
        const significance = normalizeString(p.significance);
        const eventId = normalizeNumber(p.eventid);
        const issuedMs = parseIemTime(p.issue);
        const year =
            normalizeNumber(p.year) ?? (issuedMs === null ? null : new Date(issuedMs).getUTCFullYear());
        if (!coordinates || !wfo || !phenomena || !significance || eventId === null || year === null)
            continue;
        const polygonBeginMs = parseIemTime(p.polygon_begin);
        out.push({
            id:
                normalizeNullableString(f.id) ??
                `${wfo}.${phenomena}.${significance}.${String(eventId).padStart(4, '0')}.${polygonBeginMs === null ? year : iso(polygonBeginMs)}`,
            eventKey: `${wfo}.${phenomena}.${significance}.${String(eventId).padStart(4, '0')}.${year}`,
            wfo,
            phenomena,
            significance,
            eventId,
            year,
            status: normalizeString(p.status),
            name: normalizeNullableString(p.ps),
            productId: normalizeNullableString(p.product_id),
            issuedMs,
            expiresMs: parseIemTime(p.expire_utc) ?? parseIemTime(p.expire),
            polygonBeginMs,
            polygonEndMs: parseIemTime(p.polygon_end),
            isEmergency: flag(p.is_emergency),
            isPds: flag(p.is_pds),
            tags: {
                windKt: normalizeNumber(p.windtag),
                hailIn: normalizeNumber(p.hailtag),
                tornado: tagText(p.tornadotag),
                damage: tagText(p.damagetag),
                windThreat: tagText(p.windthreat),
                hailThreat: tagText(p.hailthreat),
                floodDamage: tagText(p.floodtag_damage),
                squall: tagText(p.squalltag),
                waterspout: tagText(p.waterspouttag),
            },
            href: normalizeNullableString(p.href) ?? normalizeNullableString(p.link),
            coordinates,
        });
    }
    return out;
}

export async function fetchIemWarnings(
    query: IemWarningQuery,
    config: IemConfig = {},
    signal?: AbortSignal,
): Promise<StormBasedWarning[]> {
    return parseIemWarnings(await getJson(config, iemWarningsUrl(query, config.baseUrl), 'warning', signal));
}

// ---- SPC mesoscale discussions ----

export interface SpcMesoscaleDiscussion {
    year: number;
    number: number;
    productId: string | null;
    issuedMs: number | null;
    expiresMs: number | null;
    /** `Severe potential...Tornado Watch likely` and the like. */
    concerning: string | null;
    /** Chance of a watch, percent. */
    watchConfidence: number | null;
    /** Most probable intensities SPC gave, as written (`95 MPH`, `1.5 IN`, `105 MPH`...). */
    mostProbableTornado: string | null;
    mostProbableHail: string | null;
    mostProbableGust: string | null;
    /** The discussion on SPC's site and on IEM's. */
    spcUrl: string | null;
    href: string | null;
}

/** Discussions whose area held a point, newest first as IEM sends them. */
export function iemMcdsAtUrl(lat: number, lon: number, baseUrl = IEM_BASE_URL): string {
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new RangeError('Point out of range');
    return `${baseUrl}/json/spcmcd.py?${new URLSearchParams({ lat: String(lat), lon: String(lon) })}`;
}

export function parseIemMcds(json: unknown): SpcMesoscaleDiscussion[] {
    const rows = (json as { mcds?: unknown } | null)?.mcds;
    if (!Array.isArray(rows)) return [];
    const out: SpcMesoscaleDiscussion[] = [];
    for (const r of rows as Record<string, unknown>[]) {
        const year = normalizeNumber(r?.year);
        const number = normalizeNumber(r?.product_num);
        if (year === null || number === null) continue;
        out.push({
            year,
            number,
            productId: normalizeNullableString(r.product_id),
            issuedMs: parseIemTime(r.utc_issue),
            expiresMs: parseIemTime(r.utc_expire),
            concerning: normalizeNullableString(r.concerning),
            watchConfidence: normalizeNumber(r.watch_confidence),
            mostProbableTornado: tagText(r.most_prob_tornado),
            mostProbableHail: tagText(r.most_prob_hail),
            mostProbableGust: tagText(r.most_prob_gust),
            spcUrl: normalizeNullableString(r.spcurl),
            href: normalizeNullableString(r.product_href),
        });
    }
    return out;
}

export async function fetchIemMcdsAt(
    lat: number,
    lon: number,
    config: IemConfig = {},
    signal?: AbortSignal,
): Promise<SpcMesoscaleDiscussion[]> {
    return parseIemMcds(await getJson(config, iemMcdsAtUrl(lat, lon, config.baseUrl), 'MCD', signal));
}

// ---- SPC convective outlooks ----

export interface SpcOutlookAtPoint {
    /** Outlook day, 1 to 8. */
    day: number;
    /** `CATEGORICAL`, `TORNADO`, `HAIL`, `WIND` or `ANY SEVERE`. */
    category: string;
    /** `TSTM`, `MRGL`, `SLGT`, `ENH`, `MDT`, `HIGH`, or a probability (`0.05`, `SIGN`...). */
    threshold: string;
    /** Valid period, and when SPC issued the product. */
    issuedMs: number | null;
    expiresMs: number | null;
    productIssuedMs: number | null;
}

export interface IemOutlookQuery {
    lat: number;
    lon: number;
    /** Outlook day; defaults to 1. */
    day?: number;
    /** Defaults to `categorical`. */
    category?: 'categorical' | 'tornado' | 'hail' | 'wind' | 'any severe';
    /** Outlooks valid at this time; omit for the whole archive at the point. */
    validAtMs?: number;
}

export function iemOutlooksAtUrl(query: IemOutlookQuery, baseUrl = IEM_BASE_URL): string {
    const { lat, lon, day = 1, category = 'categorical' } = query;
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new RangeError('Point out of range');
    if (!(Number.isInteger(day) && day >= 1 && day <= 8)) throw new RangeError('Outlook day must be 1 to 8');
    const q = new URLSearchParams({ lat: String(lat), lon: String(lon), day: String(day), cat: category });
    if (query.validAtMs !== undefined) q.set('time', iso(query.validAtMs));
    return `${baseUrl}/json/spcoutlook.py?${q.toString()}`;
}

export function parseIemOutlooks(json: unknown): SpcOutlookAtPoint[] {
    const rows = (json as { outlooks?: unknown } | null)?.outlooks;
    if (!Array.isArray(rows)) return [];
    const out: SpcOutlookAtPoint[] = [];
    for (const r of rows as Record<string, unknown>[]) {
        const day = normalizeNumber(r?.day);
        const threshold = normalizeNullableString(r?.threshold);
        if (day === null || threshold === null) continue;
        out.push({
            day,
            category: normalizeString(r.category).toUpperCase(),
            threshold,
            issuedMs: parseIemTime(r.utc_issue),
            expiresMs: parseIemTime(r.utc_expire),
            productIssuedMs: parseIemTime(r.utc_product_issue),
        });
    }
    return out;
}

export async function fetchIemOutlooksAt(
    query: IemOutlookQuery,
    config: IemConfig = {},
    signal?: AbortSignal,
): Promise<SpcOutlookAtPoint[]> {
    return parseIemOutlooks(
        await getJson(config, iemOutlooksAtUrl(query, config.baseUrl), 'outlook', signal),
    );
}

// ---- NWS text products ----

/** One text product from the AFOS archive. */
export interface IemTextProduct {
    /** WMO heading: data type (`WFUS54`), office (`KOUN`) and `DDHHMM` stamp. */
    wmo: { ttaaii: string; cccc: string; ddhhmm: string } | null;
    /** AWIPS id (`TOROUN`) from the line after the heading. */
    awipsId: string | null;
    /** Issue time from the heading's stamp, resolved to the month nearest the query. */
    issuedMs: number | null;
    text: string;
}

export interface IemTextQuery extends TimeRange {
    /** AWIPS id (`AFDOUN`, `SWODY1`, `TOROUN`). */
    pil: string;
    /** Most products one request returns; defaults to 100. */
    limit?: number;
}

export function iemTextUrl(query: IemTextQuery, baseUrl = IEM_BASE_URL): string {
    if (!/^[A-Z0-9]{3,6}$/.test(query.pil)) throw new RangeError(`Not an AWIPS id: ${query.pil}`);
    if (!(query.endMs >= query.startMs)) throw new RangeError('Time range ends before it starts');
    const q = new URLSearchParams({
        pil: query.pil,
        sdate: iso(query.startMs),
        edate: iso(query.endMs),
        fmt: 'text',
        limit: String(query.limit ?? 100),
    });
    return `${baseUrl}/cgi-bin/afos/retrieve.py?${q.toString()}`;
}

/** A `DDHHMM` stamp as the UTC time nearest `nearMs` with that day, hour and minute. */
export function resolveDayHourMinute(ddhhmm: string, nearMs: number): number | null {
    const m = /^(\d{2})(\d{2})(\d{2})$/.exec(ddhhmm);
    if (!m || +m[2] > 23 || +m[3] > 59) return null;
    const near = new Date(nearMs);
    let best: number | null = null;
    for (const shift of [-1, 0, 1]) {
        const ms = Date.UTC(near.getUTCFullYear(), near.getUTCMonth() + shift, +m[1], +m[2], +m[3]);
        if (new Date(ms).getUTCDate() !== +m[1]) continue;
        if (best === null || Math.abs(ms - nearMs) < Math.abs(best - nearMs)) best = ms;
    }
    return best;
}

/**
 * Products of a `retrieve.py` text answer. Each product is framed by SOH (`\x01`) and ETX (`\x03`);
 * an answer without the framing reads as one product. `nearMs` dates the headings.
 */
export function parseIemTextProducts(text: string, nearMs: number = Date.now()): IemTextProduct[] {
    const out: IemTextProduct[] = [];
    for (const chunk of text.split('\x03')) {
        const body = chunk
            .replace(/\x01/g, '')
            .replace(/\r*\n|\r/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/^\s*\n/, '')
            .trimEnd();
        if (!body.trim()) continue;
        const lines = body.split('\n').map((l) => l.trim());
        // Skip the transmission sequence number some products open with (`000`, `123`).
        let k = /^\d{3}$/.test(lines[0] ?? '') ? 1 : 0;
        const head = /^([A-Z]{4}\d{2}) ([A-Z]{4}) (\d{6})(?: [A-Z]{3})?$/.exec(lines[k] ?? '');
        const wmo = head ? { ttaaii: head[1], cccc: head[2], ddhhmm: head[3] } : null;
        if (head) k++;
        const awipsId = /^[A-Z0-9]{4,6}$/.test(lines[k] ?? '') ? lines[k] : null;
        out.push({
            wmo,
            awipsId,
            issuedMs: wmo ? resolveDayHourMinute(wmo.ddhhmm, nearMs) : null,
            text: body.trim(),
        });
    }
    return out;
}

export async function fetchIemText(
    query: IemTextQuery,
    config: IemConfig = {},
    signal?: AbortSignal,
): Promise<IemTextProduct[]> {
    const response = await request(config, iemTextUrl(query, config.baseUrl), { signal });
    if (!response.ok) throw new Error(`IEM text request failed: HTTP ${response.status}`);
    const mid = query.startMs + (query.endMs - query.startMs) / 2;
    return parseIemTextProducts(await response.text(), mid);
}
