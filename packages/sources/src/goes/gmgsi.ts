import { dailyTimeListing } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import { listS3Pages } from '@edgewarn/web-utils/net';
import type { DataSourceEntry, S3Object } from '@edgewarn/web-utils/net';

/**
 * GMGSI, NOAA's Global Mosaic of Geostationary Satellite Imagery: one global image an hour per channel,
 * blended from every geostationary satellite. Files live under `GMGSI_<channel>/YYYY/MM/DD/HH/`. Until
 * early June 2025 they were named `GLOBCOMPLIR_nc.YYYYMMDDHH`; since then `GLOBCOMPLIR_v3r0_blend_s…_e…_c….nc`
 * (both styles sit side by side for a few days). Read a file with `readGmgsi` from `/goes`.
 */

export const GMGSI_BUCKET_URL = 'https://noaa-gmgsi-pds.s3.amazonaws.com';
/** First UTC day in the bucket. */
export const GMGSI_ARCHIVE_START = '2021-07-12';

export type GmgsiChannelId = 'LW' | 'SW' | 'VIS' | 'WV' | 'SSR';

export interface GmgsiChannel {
    id: GmgsiChannelId;
    label: string;
    /** Top-level directory in the bucket. */
    dir: string;
    /** File-name stem (`GLOBCOMPLIR`). */
    stem: string;
    /** Last UTC day with files, or null while the channel is still published. */
    archiveEnd: string | null;
}

export const GMGSI_CHANNELS: readonly GmgsiChannel[] = [
    { id: 'LW', label: 'Longwave IR', dir: 'GMGSI_LW', stem: 'GLOBCOMPLIR', archiveEnd: null },
    { id: 'SW', label: 'Shortwave IR', dir: 'GMGSI_SW', stem: 'GLOBCOMPSIR', archiveEnd: null },
    { id: 'VIS', label: 'Visible', dir: 'GMGSI_VIS', stem: 'GLOBCOMPVIS', archiveEnd: null },
    { id: 'WV', label: 'Water vapor', dir: 'GMGSI_WV', stem: 'GLOBCOMPWV', archiveEnd: null },
    {
        id: 'SSR',
        label: 'Shortwave reflectance',
        dir: 'GMGSI_SSR',
        stem: 'GLOBCOMPSSR',
        archiveEnd: '2025-06-03',
    },
];

/** The mosaic in the source registry. */
export const GMGSI_SOURCE: DataSourceEntry = {
    id: 'gmgsi',
    label: 'GMGSI global satellite mosaic',
    kind: 'satellite',
    provider: 'NOAA NESDIS',
    origin: GMGSI_BUCKET_URL,
    history: true,
    archiveStart: GMGSI_ARCHIVE_START,
    archiveEnd: null,
    corsVerifiedOn: '2026-12-01',
    listing: 'daily',
    cadenceMs: 3_600_000,
    latencyMs: 40 * 60_000,
    attribution: 'NOAA NESDIS GMGSI via the AWS Open Data Registry',
};

export function getGmgsiChannel(id: string): GmgsiChannel | undefined {
    return GMGSI_CHANNELS.find((c) => c.id === id);
}

/** One hourly image. */
export interface GmgsiFrame extends S3Object {
    channel: GmgsiChannelId;
    /** Nominal time of the image (the top of its hour), epoch ms. */
    timeMs: number;
    /** `v3` for the current names, `legacy` for `_nc.YYYYMMDDHH`. */
    naming: 'v3' | 'legacy';
}

const KEY_RE =
    /^GMGSI_(LW|SW|VIS|WV|SSR)\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})\/(GLOBCOMP[A-Z]+)(?:_nc\.(\d{10})|_v\d+r\d+_blend_s(\d{12})\d{3}_e\d{15}_c\d{15}\.nc)$/;

/** Parse a GMGSI key; null for anything that is not an hourly image or whose name disagrees with its directory. */
export function parseGmgsiKey(key: string, size = 0): GmgsiFrame | null {
    const m = KEY_RE.exec(key);
    if (!m) return null;
    const [, id, y, mo, d, h, stem, legacy, start] = m;
    const channel = getGmgsiChannel(id);
    if (!channel || channel.stem !== stem) return null;
    const stamp = legacy ?? start.slice(0, 10);
    if (stamp !== `${y}${mo}${d}${h}`) return null;
    if (start && start.slice(10, 12) !== '00') return null;
    const timeMs = Date.UTC(+y, +mo - 1, +d, +h);
    if (new Date(timeMs).getUTCDate() !== +d || +h > 23) return null;
    return { key, size, channel: channel.id, timeMs, naming: legacy ? 'legacy' : 'v3' };
}

/** `GMGSI_LW/YYYY/MM/DD/` for the UTC day holding `date`. */
export function gmgsiDayPrefix(channel: GmgsiChannelId, date: Date): string {
    const iso = date.toISOString();
    return `GMGSI_${channel}/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/`;
}

export const gmgsiUrl = (key: string, baseUrl = GMGSI_BUCKET_URL): string => `${baseUrl}/${key}`;

/** One image per hour, oldest first: where an hour holds both naming styles, the current one wins. */
export function gmgsiFramesFromKeys(objects: readonly S3Object[]): GmgsiFrame[] {
    const byHour = new Map<string, GmgsiFrame>();
    for (const o of objects) {
        const f = parseGmgsiKey(o.key, o.size);
        if (!f) continue;
        const slot = `${f.channel}:${f.timeMs}`;
        const had = byHour.get(slot);
        if (!had || (had.naming === 'legacy' && f.naming === 'v3')) byHour.set(slot, f);
    }
    return [...byHour.values()].sort((a, b) => a.timeMs - b.timeMs);
}

export interface GmgsiListingOptions {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    /** Bucket URL; defaults to {@link GMGSI_BUCKET_URL}. */
    baseUrl?: string;
}

/** Every image of a channel on the UTC day holding `day`. Days outside the channel's archive list nothing. */
export async function listGmgsiDay(
    channel: GmgsiChannelId,
    day: Date,
    opts: GmgsiListingOptions = {},
): Promise<GmgsiFrame[]> {
    const entry = getGmgsiChannel(channel);
    if (!entry) throw new RangeError(`Unknown GMGSI channel ${channel}`);
    const dayIso = day.toISOString().slice(0, 10);
    if (dayIso < GMGSI_ARCHIVE_START || (entry.archiveEnd !== null && dayIso > entry.archiveEnd)) return [];
    const objects: S3Object[] = [];
    await listS3Pages(
        opts.baseUrl ?? GMGSI_BUCKET_URL,
        { prefix: gmgsiDayPrefix(channel, day) },
        { fetcher: opts.fetcher, signal: opts.signal, label: 'GMGSI' },
        (page) => {
            objects.push(...page.objects);
        },
    );
    return gmgsiFramesFromKeys(objects);
}

/** One channel as a time listing: frame ids are the keys, times the top of each hour. */
export function gmgsiTimeListing(
    channel: GmgsiChannelId,
    opts: GmgsiListingOptions = {},
): TimeListing<GmgsiFrame> {
    return dailyTimeListing({
        source: `gmgsi:${channel}`,
        listDay: (day, o) => listGmgsiDay(channel, day, { ...opts, signal: o.signal ?? opts.signal }),
        timeOf: (f) => f.timeMs,
        idOf: (f) => f.key,
    });
}
