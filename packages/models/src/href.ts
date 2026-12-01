import { decodeGrib2ToHalf, parseIdx } from '@edgewarn/web-utils/grib2';
import type { IdxEntry, ModelGrid } from '@edgewarn/web-utils/grib2';
import type { DataSourceEntry } from '@edgewarn/web-utils/net';

/**
 * Ensemble products of NCEP's High-Resolution Ensemble Forecast on NOMADS: one directory a day,
 * `href.YYYYMMDD/ensprod/`, holding `href.tCCz.<domain>.<product>.fHH.grib2` and, where NCEP writes one, its
 * wgrib2 `.idx`. NOMADS keeps the last few days only. The products are the ensemble mean (`mean`), the
 * probability-matched mean (`pmmn`) and its local version (`lpmm`), the blended mean (`avrg`), neighbourhood
 * and point probabilities (`prob`), ensemble agreement scale probabilities (`eas`) and the spread (`sprd`).
 * Each message carries its own grid, so a field decodes without a dataset config. NOMADS was not checked for
 * CORS, so hosts pass a proxy as `baseUrl` or a fetch that rewrites the URL.
 */

export const HREF_BASE_URL = 'https://nomads.ncep.noaa.gov/pub/data/nccf/com/href/prod';

export const HREF_PRODUCTS = ['mean', 'pmmn', 'lpmm', 'avrg', 'prob', 'eas', 'sprd'] as const;
export type HrefProduct = (typeof HREF_PRODUCTS)[number];

export const HREF_DOMAINS = ['conus', 'ak', 'hi', 'pr'] as const;
export type HrefDomain = (typeof HREF_DOMAINS)[number];

/** Last forecast hour of a run. */
export const HREF_MAX_STEP = 48;

export const HREF_SOURCE: DataSourceEntry = {
    id: 'href',
    label: 'HREF ensemble products',
    kind: 'model',
    provider: 'NOAA NCEP',
    origin: 'https://nomads.ncep.noaa.gov',
    history: false,
    archiveStart: null,
    archiveEnd: null,
    corsVerifiedOn: null,
    listing: 'ring',
    cadenceMs: 6 * 3_600_000,
    latencyMs: 3 * 3_600_000,
    attribution: 'NOAA NCEP High-Resolution Ensemble Forecast via NOMADS',
};

export interface HrefFileKey {
    /** Run day, `YYYYMMDD`. */
    date: string;
    cycle: number;
    domain: HrefDomain;
    product: HrefProduct;
    /** Forecast hour. */
    step: number;
}

export interface HrefFile extends HrefFileKey {
    name: string;
    /** Whether the directory lists a `.idx` beside the file. */
    hasIdx: boolean;
}

export interface HrefRun {
    date: string;
    cycle: number;
    domain: HrefDomain;
    /** Run start, epoch ms. */
    initMs: number;
    /** Product to forecast hours listed for it, ascending. */
    steps: Partial<Record<HrefProduct, number[]>>;
}

export interface HrefOptions {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    /** Product root or a proxy for it; defaults to {@link HREF_BASE_URL}. */
    baseUrl?: string;
}

const DATE = /^\d{8}$/;
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function checkKey(k: HrefFileKey): void {
    if (!DATE.test(k.date)) throw new RangeError(`Not a run day: ${k.date}`);
    if (!Number.isInteger(k.cycle) || k.cycle < 0 || k.cycle > 23)
        throw new RangeError(`Not a cycle: ${k.cycle}`);
    if (!Number.isInteger(k.step) || k.step < 0 || k.step > HREF_MAX_STEP)
        throw new RangeError(`Not a forecast hour: ${k.step}`);
    if (!HREF_DOMAINS.includes(k.domain)) throw new RangeError(`Not an HREF domain: ${String(k.domain)}`);
    if (!HREF_PRODUCTS.includes(k.product)) throw new RangeError(`Not an HREF product: ${String(k.product)}`);
}

export const hrefDayUrl = (date: string, baseUrl = HREF_BASE_URL): string => {
    if (!DATE.test(date)) throw new RangeError(`Not a run day: ${date}`);
    return `${baseUrl}/href.${date}/ensprod/`;
};

export const hrefFileName = (k: HrefFileKey): string => {
    checkKey(k);
    return `href.t${pad(k.cycle)}z.${k.domain}.${k.product}.f${pad(k.step)}.grib2`;
};

export const hrefFileUrl = (k: HrefFileKey, baseUrl = HREF_BASE_URL): string =>
    `${hrefDayUrl(k.date, baseUrl)}${hrefFileName(k)}`;

export const hrefIdxUrl = (k: HrefFileKey, baseUrl = HREF_BASE_URL): string =>
    `${hrefFileUrl(k, baseUrl)}.idx`;

/** Epoch ms of a run's start. */
export const hrefInitMs = (date: string, cycle: number): number =>
    Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), cycle);

/** Link targets of a directory index page. */
const links = (html: string): string[] =>
    [...html.matchAll(/href="([^"?#]+)"/gi)].map((m) => m[1].split('/').filter(Boolean).pop() ?? '');

/** Run days of the product root's index, oldest first. */
export function parseHrefDays(html: string): string[] {
    const days = new Set<string>();
    for (const name of links(html)) {
        const m = /^href\.(\d{8})$/.exec(name);
        if (m) days.add(m[1]);
    }
    return [...days].sort();
}

const FILE = /^href\.t(\d{2})z\.([a-z]+)\.([a-z]+)\.f(\d{2,3})\.grib2(\.idx)?$/;

/** Product files of a day's `ensprod/` index, with whether each has an index. Unknown names are skipped. */
export function parseHrefFiles(html: string, date: string): HrefFile[] {
    const files = new Map<string, HrefFile>();
    for (const name of links(html)) {
        const m = FILE.exec(name);
        if (!m) continue;
        const domain = m[2] as HrefDomain;
        const product = m[3] as HrefProduct;
        if (!HREF_DOMAINS.includes(domain) || !HREF_PRODUCTS.includes(product)) continue;
        const base = m[5] ? name.slice(0, -4) : name;
        const seen = files.get(base);
        const hasIdx = !!m[5] || (seen?.hasIdx ?? false);
        files.set(base, { name: base, date, cycle: +m[1], domain, product, step: +m[4], hasIdx });
    }
    return [...files.values()].sort(
        (a, b) => a.cycle - b.cycle || a.step - b.step || a.name.localeCompare(b.name),
    );
}

/** The runs a day's files make up, one per cycle and domain, oldest first. */
export function hrefRunsOf(files: readonly HrefFile[]): HrefRun[] {
    const runs = new Map<string, HrefRun>();
    for (const f of files) {
        const key = `${f.date}${pad(f.cycle)}${f.domain}`;
        let run = runs.get(key);
        if (!run) {
            run = {
                date: f.date,
                cycle: f.cycle,
                domain: f.domain,
                initMs: hrefInitMs(f.date, f.cycle),
                steps: {},
            };
            runs.set(key, run);
        }
        const steps = (run.steps[f.product] ??= []);
        if (!steps.includes(f.step)) steps.push(f.step);
    }
    for (const run of runs.values()) for (const s of Object.values(run.steps)) s.sort((a, b) => a - b);
    return [...runs.values()].sort((a, b) => a.initMs - b.initMs || a.domain.localeCompare(b.domain));
}

async function get(opts: HrefOptions, url: string, init: RequestInit = {}): Promise<Response> {
    const f = opts.fetcher ?? ((input, i) => fetch(input, i));
    return f(url, { ...init, signal: opts.signal });
}

/** Run days NOMADS holds, oldest first. */
export async function listHrefDays(opts: HrefOptions = {}): Promise<string[]> {
    const res = await get(opts, `${opts.baseUrl ?? HREF_BASE_URL}/`);
    if (!res.ok) throw new Error(`HREF listing failed: HTTP ${res.status}`);
    return parseHrefDays(await res.text());
}

/** One day's product files; empty when the day is gone. */
export async function listHrefFiles(date: string, opts: HrefOptions = {}): Promise<HrefFile[]> {
    const res = await get(opts, hrefDayUrl(date, opts.baseUrl));
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`HREF listing failed: HTTP ${res.status}`);
    return parseHrefFiles(await res.text(), date);
}

/** The runs of the newest `days` days NOMADS holds (default 2), oldest first, for one domain or all. */
export async function listHrefRuns(
    opts: HrefOptions & { days?: number; domain?: HrefDomain } = {},
): Promise<HrefRun[]> {
    const days = (await listHrefDays(opts)).slice(-(opts.days ?? 2));
    const runs: HrefRun[] = [];
    for (const day of days) runs.push(...hrefRunsOf(await listHrefFiles(day, opts)));
    return opts.domain ? runs.filter((r) => r.domain === opts.domain) : runs;
}

/** A file's inventory, or null when NCEP wrote no `.idx` for it. */
export async function fetchHrefInventory(
    key: HrefFileKey,
    opts: HrefOptions = {},
): Promise<IdxEntry[] | null> {
    const res = await get(opts, hrefIdxUrl(key, opts.baseUrl));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HREF index request failed: HTTP ${res.status}`);
    return parseIdx(await res.text());
}

/** What picks one message out of an inventory. */
export interface HrefMessageMatch {
    variable: string;
    level: string;
    /** Forecast column, e.g. `6 hour fcst` or `0-6 hour acc fcst`; any when omitted. */
    forecast?: string;
    /** A later column such as `prob >40`; when omitted, the first message without a `prob` column wins. */
    threshold?: string;
}

export function findHrefMessage(inventory: readonly IdxEntry[], match: HrefMessageMatch): IdxEntry | null {
    return (
        inventory.find(
            (e) =>
                e.variable === match.variable &&
                e.level === match.level &&
                (match.forecast === undefined || e.forecast === match.forecast) &&
                (match.threshold === undefined
                    ? !e.extra.some((x) => /^prob\b/.test(x))
                    : e.extra.some((x) => x === match.threshold)),
        ) ?? null
    );
}

/** The bytes of one message, by its inventory range. */
export async function fetchHrefMessage(
    key: HrefFileKey,
    entry: Pick<IdxEntry, 'start' | 'end'>,
    opts: HrefOptions = {},
): Promise<Uint8Array> {
    const range = `bytes=${entry.start}-${entry.end ?? ''}`;
    const res = await get(opts, hrefFileUrl(key, opts.baseUrl), { headers: { Range: range } });
    if (!res.ok) throw new Error(`HREF field request failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // A server that ignores Range sends the whole file; cut the message out of it.
    if (res.status === 200 && entry.start > 0 && bytes.byteLength > entry.start)
        return bytes.subarray(entry.start, entry.end === null ? undefined : entry.end + 1);
    return bytes;
}

export interface HrefField {
    entry: IdxEntry;
    grid: ModelGrid;
    /** Values as float16 bits, row by row in the message's scan order; NaN where masked. */
    data: Uint16Array;
}

/**
 * One field: the file's inventory, the message that matches, and that message decoded. Null when the file has
 * no inventory or no message matches; the host can then try another product or hour.
 */
export async function fetchHrefField(
    key: HrefFileKey,
    match: HrefMessageMatch,
    opts: HrefOptions = {},
): Promise<HrefField | null> {
    const inventory = await fetchHrefInventory(key, opts);
    const entry = inventory && findHrefMessage(inventory, match);
    if (!entry) return null;
    const { grid, data } = decodeGrib2ToHalf(await fetchHrefMessage(key, entry, opts));
    return { entry, grid, data };
}
