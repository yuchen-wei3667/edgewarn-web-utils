import { normalizeFrames } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import { dayToMs, listS3Pages } from '@edgewarn/web-utils/net';
import type { DataSourceEntry, S3Object } from '@edgewarn/web-utils/net';
import { GOES_SATELLITES } from './registry.ts';
import type { GoesSatelliteEntry } from './registry.ts';

/**
 * Geostationary Lightning Mapper files (GLM-L2-LCFA) in each GOES-R satellite's bucket: one file per
 * 20 seconds under `GLM-L2-LCFA/YYYY/DDD/HH/`, named `OR_GLM-L2-LCFA_G18_s…_e…_c….nc`. Read a file's
 * flashes with `readGlmFlashes` from `/goes`.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Never list more hours than this in one call: an hour is 180 files. */
export const GLM_MAX_LISTING_HOURS = 6;
/** One file covers this long. */
export const GLM_FILE_MS = 20_000;

/** UTC days with GLM files in each satellite's bucket: from and to, both inclusive (null: still published). */
export const GLM_ARCHIVE: Readonly<Record<16 | 17 | 18 | 19, { from: string; to: string | null }>> = {
    16: { from: '2018-02-13', to: '2025-04-07' },
    17: { from: '2018-08-22', to: '2023-01-10' },
    18: { from: '2022-09-19', to: null },
    19: { from: '2025-01-15', to: null },
};

/** GLM in the source registry; files come from the bucket of the satellite holding the slot. */
export const GLM_SOURCE: DataSourceEntry = {
    id: 'glm',
    label: 'GOES Geostationary Lightning Mapper',
    kind: 'satellite',
    provider: 'NOAA NESDIS',
    origin: 'https://noaa-goes19.s3.amazonaws.com',
    history: true,
    archiveStart: GLM_ARCHIVE[16].from,
    archiveEnd: null,
    corsVerifiedOn: '2026-12-02',
    listing: 'hourly',
    cadenceMs: GLM_FILE_MS,
    latencyMs: 60_000,
    attribution: 'NOAA GOES-R GLM via the AWS Open Data Registry',
};

const hasGlm = (s: GoesSatelliteEntry, timeMs: number): boolean => {
    const { from, to } = GLM_ARCHIVE[s.number];
    return timeMs >= dayToMs(from) && (to === null || timeMs < dayToMs(to) + DAY);
};

/**
 * The satellite whose GLM covers `slot` at `timeMs`: the operational one if it has GLM files that day,
 * else the newest one in the slot that has. Null when none has.
 */
export function glmSatelliteFor(slot: 'east' | 'west', timeMs: number): GoesSatelliteEntry | null {
    const covering = GOES_SATELLITES.filter((s) => s.slot === slot && hasGlm(s, timeMs)).sort(
        (a, b) => b.number - a.number,
    );
    const operational = covering.find(
        (s) =>
            timeMs >= dayToMs(s.operational.from) &&
            (s.operational.to === null || timeMs < dayToMs(s.operational.to)),
    );
    return operational ?? covering[0] ?? null;
}

/** One 20-second GLM file. */
export interface GlmFrame extends S3Object {
    /** File tag of the satellite (`G18`). */
    satellite: string;
    /** Bucket the key belongs to. */
    baseUrl: string;
    /** Start and end of the file's window, epoch ms. */
    startMs: number;
    endMs: number;
}

const KEY_RE =
    /^GLM-L2-LCFA\/(\d{4})\/(\d{3})\/(\d{2})\/OR_GLM-L2-LCFA_(G1[6-9])_s(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})(\d)_e(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})(\d)_c\d{14}\.nc$/;

const stamp = (y: string, doy: string, h: string, m: string, s: string, tenth: string) =>
    Date.UTC(+y, 0, +doy, +h, +m, +s, +tenth * 100);

/** Parse a GLM key; null for anything else, or a file whose start disagrees with its folder. */
export function parseGlmKey(key: string, size = 0, baseUrl = ''): GlmFrame | null {
    const m = KEY_RE.exec(key);
    if (!m) return null;
    const [, y, doy, h, sat, sy, sdoy, sh, sm, ss, st, ey, edoy, eh, em, es, et] = m;
    if (sy !== y || sdoy !== doy || sh !== h || +doy < 1 || +doy > 366 || +sm > 59 || +ss > 59) return null;
    const startMs = stamp(sy, sdoy, sh, sm, ss, st);
    if (new Date(startMs).getUTCFullYear() !== +y) return null;
    return { key, size, satellite: sat, baseUrl, startMs, endMs: stamp(ey, edoy, eh, em, es, et) };
}

/** `GLM-L2-LCFA/YYYY/DDD/HH/` for the UTC hour holding `date`. */
export function glmHourPrefix(date: Date): string {
    const y = date.getUTCFullYear();
    const doy = Math.floor((date.getTime() - Date.UTC(y, 0, 1)) / DAY) + 1;
    return `GLM-L2-LCFA/${y}/${String(doy).padStart(3, '0')}/${String(date.getUTCHours()).padStart(2, '0')}/`;
}

export const glmUrl = (frame: Pick<GlmFrame, 'key' | 'baseUrl'>): string => `${frame.baseUrl}/${frame.key}`;

export interface GlmListingOptions {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    /**
     * Replaces the satellite's bucket URL (a proxy). `{n}` is replaced by the satellite's number:
     * `/api/goes{n}` lists GOES-18 from `/api/goes18`.
     */
    baseUrl?: string;
}

const bucketFor = (s: GoesSatelliteEntry, opts: GlmListingOptions) =>
    opts.baseUrl ? opts.baseUrl.replace('{n}', String(s.number)) : s.origin;

/**
 * GLM files from the satellite covering `slot` whose window overlaps `[from, to]`, oldest first,
 * read hour by hour (at most {@link GLM_MAX_LISTING_HOURS}). Hours no satellite covers list nothing.
 */
export async function listGlm(
    slot: 'east' | 'west',
    from: Date,
    to: Date,
    opts: GlmListingOptions = {},
): Promise<GlmFrame[]> {
    const startMs = from.getTime();
    const endMs = to.getTime();
    if (!(endMs >= startMs)) throw new RangeError('Time range ends before it starts');
    const firstHour = Math.floor(startMs / HOUR) * HOUR;
    if ((endMs - firstHour) / HOUR >= GLM_MAX_LISTING_HOURS)
        throw new RangeError(`GLM listing spans more than ${GLM_MAX_LISTING_HOURS} hours`);
    const out: GlmFrame[] = [];
    for (let hour = firstHour; hour <= endMs; hour += HOUR) {
        opts.signal?.throwIfAborted();
        const satellite = glmSatelliteFor(slot, hour);
        if (!satellite) continue;
        const baseUrl = bucketFor(satellite, opts);
        await listS3Pages(
            baseUrl,
            { prefix: glmHourPrefix(new Date(hour)) },
            { fetcher: opts.fetcher, signal: opts.signal, label: 'GLM' },
            (page) => {
                for (const o of page.objects) {
                    const f = parseGlmKey(o.key, o.size, baseUrl);
                    if (f && f.satellite === satellite.tag && f.endMs > startMs && f.startMs <= endMs)
                        out.push(f);
                }
            },
        );
    }
    return out.sort((a, b) => a.startMs - b.startMs);
}

/** {@link listGlm} as a time listing: frame ids are `G18:<start ms>`, times the file starts. */
export function glmTimeListing(slot: 'east' | 'west', opts: GlmListingOptions = {}): TimeListing<GlmFrame> {
    return {
        source: `glm-${slot}`,
        async list(range, o = {}) {
            const frames = await listGlm(slot, new Date(range.startMs), new Date(range.endMs), {
                ...opts,
                signal: o.signal ?? opts.signal,
            });
            return normalizeFrames(
                frames.map((f) => ({ id: `${f.satellite}:${f.startMs}`, timeMs: f.startMs, item: f })),
            );
        },
    };
}
