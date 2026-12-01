import { listS3Pages } from '@edgewarn/web-utils/net';
import { dailyTimeListing } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';

/**
 * The National Digital Forecast Database: the official NWS forecast grids. NOAA's bucket keeps every
 * issuance as a WMO bundle (`wmo/<element>/YYYY/MM/DD/<TTAAii>_KWBN_<YYYYMMDDHHMM>`): one file per element,
 * region and day range, holding one GRIB2 message per valid time, each behind its own WMO bulletin header.
 * There are no `.idx` files, so a bundle is indexed by walking its frames, either from bytes in hand or
 * with small range reads, and a message is then decoded like any other (`decodeGrib2ToLevels`).
 */

export const NDFD_BUCKET = 'https://noaa-ndfd-pds.s3.amazonaws.com';
/** First UTC day of the `wmo/` archive. */
export const NDFD_ARCHIVE_START = '2020-04-16';

export type NdfdElementKind = 'instant' | 'max' | 'min' | 'accum' | 'probability';

export interface NdfdElement {
    id: string;
    label: string;
    units: string;
    /** Directory under `wmo/`. */
    dir: string;
    /** Second letter of the WMO header (`YEUZ98`: E is temperature). */
    t2: string;
    /** GRIB2 discipline, category and number of its messages. */
    parameter: readonly [number, number, number];
    kind: NdfdElementKind;
}

const element = (
    id: string,
    label: string,
    units: string,
    t2: string,
    parameter: readonly [number, number, number],
    kind: NdfdElementKind,
): NdfdElement => ({ id, label, units, dir: id, t2, parameter, kind });

/** The common elements, measured from the 30 Nov 2026 issuances. */
export const NDFD_ELEMENTS = {
    temp: element('temp', 'Temperature', 'K', 'E', [0, 0, 0], 'instant'),
    td: element('td', 'Dewpoint', 'K', 'F', [0, 0, 6], 'instant'),
    maxt: element('maxt', 'Daytime high', 'K', 'G', [0, 0, 4], 'max'),
    mint: element('mint', 'Overnight low', 'K', 'H', [0, 0, 5], 'min'),
    rhm: element('rhm', 'Relative humidity', '%', 'R', [0, 1, 1], 'instant'),
    sky: element('sky', 'Sky cover', '%', 'A', [0, 6, 1], 'instant'),
    wspd: element('wspd', 'Wind speed', 'm/s', 'C', [0, 2, 1], 'instant'),
    wdir: element('wdir', 'Wind direction', 'degrees', 'B', [0, 2, 0], 'instant'),
    wgust: element('wgust', 'Wind gust', 'm/s', 'W', [0, 2, 22], 'instant'),
    qpf: element('qpf', 'Precipitation amount', 'mm', 'I', [0, 1, 8], 'accum'),
    pop12: element('pop12', '12-hour chance of precipitation', '%', 'D', [0, 1, 8], 'probability'),
} as const satisfies Record<string, NdfdElement>;

export type NdfdElementId = keyof typeof NDFD_ELEMENTS;

/** Third letter of the WMO header. */
export const NDFD_REGIONS = {
    conus: 'U',
    alaska: 'R',
    hawaii: 'S',
    puertori: 'A',
    guam: 'T',
} as const;

export type NdfdRegion = keyof typeof NDFD_REGIONS;

/**
 * The `ii` of the WMO header: which part of the forecast a bundle holds. `98` is days 1-3 and `97` days
 * 4-7 on the region's own grid (2.5 km for CONUS); `88` and `87` are the same ranges on a coarser grid
 * (5 km for CONUS). Not every element publishes every part.
 */
export type NdfdPart = '98' | '97' | '88' | '87';

export interface NdfdIssuance {
    key: string;
    url: string;
    element: NdfdElementId;
    region: NdfdRegion;
    part: NdfdPart;
    /** The WMO header, `YEUZ98`. */
    header: string;
    /** Issue time from the key, epoch ms. */
    issuedMs: number;
    /** Bytes; 0 when the key was parsed without a listing. */
    size: number;
}

const KEY =
    /^wmo\/([a-z0-9]+)\/(\d{4})\/(\d{2})\/(\d{2})\/(Y([A-Z])([A-Z])Z(\d{2}))_KWBN_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/;
const pad2 = (n: number) => String(n).padStart(2, '0');

/** The WMO header of an element's bundle for a region and part: `YEUZ98`. */
export function ndfdHeader(element: NdfdElementId, region: NdfdRegion, part: NdfdPart): string {
    return `Y${NDFD_ELEMENTS[element].t2}${NDFD_REGIONS[region]}Z${part}`;
}

/** Read a bundle key; null for anything that is not a known element, region and part. */
export function parseNdfdKey(key: string, baseUrl = NDFD_BUCKET): NdfdIssuance | null {
    const m = KEY.exec(key);
    if (!m) return null;
    const entry = Object.entries(NDFD_ELEMENTS).find(([, e]) => e.dir === m[1] && e.t2 === m[6]);
    const region = Object.entries(NDFD_REGIONS).find(([, letter]) => letter === m[7]);
    const part = m[8];
    if (!entry || !region || !['98', '97', '88', '87'].includes(part)) return null;
    const issuedMs = Date.UTC(+m[9], +m[10] - 1, +m[11], +m[12], +m[13]);
    if (`${m[2]}${m[3]}${m[4]}` !== `${m[9]}${m[10]}${m[11]}`) return null;
    return {
        key,
        url: `${baseUrl}/${key}`,
        element: entry[0] as NdfdElementId,
        region: region[0] as NdfdRegion,
        part: part as NdfdPart,
        header: m[5],
        issuedMs,
        size: 0,
    };
}

export interface NdfdListingOptions {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    /** Bucket URL (a proxy, a mirror); defaults to {@link NDFD_BUCKET}. */
    baseUrl?: string;
}

/** The prefix of one element's bundles for one region and part on one UTC day. */
export function ndfdDayPrefix(element: NdfdElementId, region: NdfdRegion, part: NdfdPart, day: Date): string {
    const d = `${day.getUTCFullYear()}/${pad2(day.getUTCMonth() + 1)}/${pad2(day.getUTCDate())}`;
    return `wmo/${NDFD_ELEMENTS[element].dir}/${d}/${ndfdHeader(element, region, part)}_KWBN_`;
}

/** Every issuance of one element, region and part on the UTC day holding `day`, oldest first. */
export async function listNdfdIssuances(
    element: NdfdElementId,
    region: NdfdRegion,
    part: NdfdPart,
    day: Date,
    opts: NdfdListingOptions = {},
): Promise<NdfdIssuance[]> {
    const baseUrl = opts.baseUrl ?? NDFD_BUCKET;
    const out: NdfdIssuance[] = [];
    await listS3Pages(
        baseUrl,
        { prefix: ndfdDayPrefix(element, region, part, day) },
        { fetcher: opts.fetcher, signal: opts.signal, label: 'NDFD' },
        (page) => {
            for (const o of page.objects) {
                const parsed = parseNdfdKey(o.key, baseUrl);
                if (parsed) out.push({ ...parsed, size: o.size });
            }
        },
    );
    return out.sort((a, b) => a.issuedMs - b.issuedMs);
}

/** Issuances as a time listing: one frame per bundle, at its issue time. */
export function ndfdTimeListing(
    element: NdfdElementId,
    region: NdfdRegion,
    part: NdfdPart,
    opts: Omit<NdfdListingOptions, 'signal'> = {},
): TimeListing<NdfdIssuance> {
    return dailyTimeListing<NdfdIssuance>({
        source: `ndfd:${element}:${region}:${part}`,
        listDay: (day, o) => listNdfdIssuances(element, region, part, day, { ...opts, signal: o.signal }),
        timeOf: (i) => i.issuedMs,
        idOf: (i) => i.key,
    });
}

// ── Bundle index ──

export interface NdfdMessage {
    /** The message's own bulletin header, `YEUB01`. */
    bulletin: string;
    /** Byte range of the GRIB2 message in the bundle: `start` inclusive, `end` exclusive. */
    start: number;
    end: number;
    discipline: number;
    category: number;
    number: number;
    /** Product definition template: 0 instant, 8 a statistic over a window, 9 a probability over one. */
    template: number;
    /** Reference (issue) time of the grids, epoch ms. */
    refMs: number;
    /** Start of the valid period; equal to `validEndMs` for an instant. */
    validStartMs: number;
    validEndMs: number;
    /** For a probability: the event is the value above this threshold (in the element's units). */
    threshold: number | null;
}

/** Bytes a frame head takes: the 19-byte length frame, a header line and the GRIB2 sections up to 4. */
const HEAD_BYTES = 1024;
const FRAME = 19;
const UNIT_MS: Record<number, number> = {
    0: 60_000,
    1: 3_600_000,
    2: 86_400_000,
    10: 3 * 3_600_000,
    11: 6 * 3_600_000,
    12: 12 * 3_600_000,
    13: 1000,
};

const u16 = (b: Uint8Array, p: number) => (b[p] << 8) | b[p + 1];
const u32 = (b: Uint8Array, p: number) =>
    ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
const i32 = (b: Uint8Array, p: number) => {
    const v = u32(b, p);
    return v & 0x80000000 ? -(v & 0x7fffffff) : v;
};
const scaleFactor = (v: number) => (v & 0x80 ? -(v & 0x7f) : v);
const timeAt = (s: Uint8Array, p: number) =>
    Date.UTC(u16(s, p), s[p + 2] - 1, s[p + 3], s[p + 4], s[p + 5], s[p + 6]);

type Head =
    | { kind: 'more' }
    | { kind: 'container'; next: number }
    | { kind: 'message'; next: number; message: NdfdMessage };

/** Read the frame at bundle offset `at` from `buf`, which holds the bundle's bytes from `base` on. */
function readHead(buf: Uint8Array, base: number, at: number): Head {
    const p = at - base;
    if (p + FRAME > buf.length) return { kind: 'more' };
    const frame = new TextDecoder('latin1').decode(buf.subarray(p, p + FRAME));
    const m = /^\*{4}(\d{10})\*{4}\n$/.exec(frame);
    if (!m) throw new Error(`NDFD bundle: no frame at byte ${at}`);
    const length = Number(m[1]);
    const lineEnd = buf.subarray(p + FRAME, Math.min(buf.length, p + FRAME + 64)).indexOf(0x0a);
    if (lineEnd < 0) return { kind: 'more' };
    const bulletin = new TextDecoder('latin1').decode(buf.subarray(p + FRAME, p + FRAME + 6));
    const body = at + FRAME + lineEnd + 1;
    const g = body - base;
    if (g + 16 > buf.length) return { kind: 'more' };
    if (u32(buf, g) !== 0x47524942) return { kind: 'container', next: body };
    if (buf[g + 7] !== 2) throw new Error(`NDFD bundle: message at byte ${body} is not GRIB2`);
    const gribLength = u32(buf, g + 8) * 2 ** 32 + u32(buf, g + 12);
    const fields: Partial<NdfdMessage> = { discipline: buf[g + 6] };
    let refMs = Number.NaN;
    for (let q = g + 16; ;) {
        if (q + 5 > buf.length) return { kind: 'more' };
        const len = u32(buf, q);
        const n = buf[q + 4];
        if (len < 5 || n === 7 || n > 8)
            throw new Error(`NDFD bundle: no section 4 in message at byte ${body}`);
        if (q + len > buf.length) return { kind: 'more' };
        const s = buf.subarray(q, q + len);
        if (n === 1) refMs = timeAt(s, 12);
        if (n === 4) {
            const template = u16(s, 7);
            const unit = UNIT_MS[s[17]];
            if (unit === undefined) throw new Error(`NDFD bundle: time unit ${s[17]} is not supported`);
            const validStartMs = refMs + i32(s, 18) * unit;
            let validEndMs = validStartMs;
            let threshold: number | null = null;
            if (template === 8) validEndMs = timeAt(s, 34);
            else if (template === 9) {
                validEndMs = timeAt(s, 47);
                threshold = u32(s, 43) * 10 ** -scaleFactor(s[42]);
            } else if (template !== 0)
                throw new Error(`NDFD bundle: product template 4.${template} is not supported`);
            const message: NdfdMessage = {
                bulletin,
                start: body,
                end: body + gribLength,
                discipline: fields.discipline!,
                category: s[9],
                number: s[10],
                template,
                refMs,
                validStartMs,
                validEndMs,
                threshold,
            };
            return { kind: 'message', next: at + FRAME + length, message };
        }
        q += len;
    }
}

/** Index a whole bundle already in memory. */
export function indexNdfdBundle(bytes: Uint8Array): NdfdMessage[] {
    const out: NdfdMessage[] = [];
    for (let at = 0; at < bytes.length;) {
        const head = readHead(bytes, 0, at);
        if (head.kind === 'more') throw new Error(`NDFD bundle: truncated at byte ${at}`);
        if (head.kind === 'message') out.push(head.message);
        at = head.next;
    }
    return out;
}

/** Read `[start, end)` of the bundle; may return fewer bytes at the end of the object. */
export type NdfdRangeReader = (start: number, end: number, signal?: AbortSignal) => Promise<Uint8Array>;

/**
 * Index a bundle of `size` bytes with one small range read per message, so the 50 MB CONUS bundles
 * are never downloaded whole to find a valid time.
 */
export async function scanNdfdBundle(
    read: NdfdRangeReader,
    size: number,
    opts: { signal?: AbortSignal; headBytes?: number } = {},
): Promise<NdfdMessage[]> {
    const out: NdfdMessage[] = [];
    for (let at = 0; at < size;) {
        let want = opts.headBytes ?? HEAD_BYTES;
        for (;;) {
            opts.signal?.throwIfAborted();
            const end = Math.min(size, at + want);
            const buf = await read(at, end, opts.signal);
            const head = readHead(buf, at, at);
            if (head.kind === 'more') {
                if (end === size || buf.length < end - at)
                    throw new Error(`NDFD bundle: truncated at byte ${at}`);
                want *= 4;
                continue;
            }
            if (head.next > size) throw new Error(`NDFD bundle: truncated at byte ${size}`);
            if (head.kind === 'message') out.push(head.message);
            at = head.next;
            break;
        }
    }
    return out;
}

/** A range reader over `fetch`, for {@link scanNdfdBundle}. */
export function fetchRangeReader(url: string, fetcher: typeof fetch = globalThis.fetch): NdfdRangeReader {
    return async (start, end, signal) => {
        const response = await fetcher(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal });
        if (!response.ok) throw new Error(`NDFD read failed: HTTP ${response.status}`);
        return new Uint8Array(await response.arrayBuffer());
    };
}

/**
 * The message valid at `timeMs`: for an instant element the newest at or before it and no more than
 * `maxOffsetMs` (default 6 hours) older, for a windowed one (high, low, amount, chance) the shortest
 * window that holds it. Null when none does.
 */
export function ndfdMessageAt(
    messages: readonly NdfdMessage[],
    timeMs: number,
    maxOffsetMs = 6 * 3_600_000,
): NdfdMessage | null {
    let best: NdfdMessage | null = null;
    for (const m of messages) {
        if (m.template === 0) {
            const fresh = m.validEndMs <= timeMs && timeMs - m.validEndMs <= maxOffsetMs;
            if (fresh && (!best || m.validEndMs > best.validEndMs)) best = m;
        } else if (m.validStartMs <= timeMs && timeMs < m.validEndMs) {
            if (!best || m.validEndMs - m.validStartMs < best.validEndMs - best.validStartMs) best = m;
        }
    }
    return best;
}
