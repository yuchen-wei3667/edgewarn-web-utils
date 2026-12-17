/**
 * Jobs on a finished volume's Level III products. A volume is a file per moment and tilt (`TLX_N1G_2026_10_20_00_09_35`),
 * so a job first reads the 256-byte headers of the candidates to learn the tilt angles, then downloads the one file
 * it wants. The tilts are named N0 to N3 by position, not by angle, which is why the angles have to be read.
 *
 * SAILS scans the lowest tilt again during the volume; each extra scan publishes N0 products under its own start time
 * (`TLX_N0B_2026_10_20_00_10_59` inside the volume of 00:09:35). A job for one of them names that key in `source.scan`.
 */
import {
    LEVEL3_PRODUCT_LETTER,
    decodeLevel3Radial,
    groupTilts,
    parseLevel3Header,
} from '@edgewarn/web-utils/nexrad';
import type { CutField, ElevationSummary, Level3Header, Level3Tilt } from '@edgewarn/web-utils/nexrad';
import type { ExpiryCache } from '@edgewarn/web-utils/net';
import { NEXRAD_LEVEL3_URL, NEXRAD_LIMITS } from './config.ts';
import type { NexradLimits } from './config.ts';
import { level3Key, level3ObjectUrl } from './listing.ts';

/** The job fields a Level III read uses. */
export interface Level3Job {
    jobId: number;
    site: string;
    /** Volume start, `YYYYMMDD-HHMMSS`. */
    volumeId: string;
    /** Moment codes wanted (REF, VEL, ZDR, RHO); the first one is read. */
    moments: string[];
    /** Target by nominal angle (resolved against this volume's tilts) or by unified elevation id. */
    elevation: { angle: number } | { id: number };
    /** `scan`: the start (`YYYYMMDD-HHMMSS`) of a SAILS repeat of the lowest tilt, read from its own N0 product. */
    source?: { kind: string; scan?: string };
}

/** What a Level III read reports. Structurally a subset of a decode worker's messages. */
export type Level3Message =
    | {
          type: 'vcp';
          jobId: number;
          volumeId: string;
          vcp: number;
          elevations: ElevationSummary[];
          selected: number | null;
      }
    | {
          type: 'revision';
          jobId: number;
          volumeId: string;
          elevationId: number;
          moment: string;
          component: 'B';
          revision: 1;
          provisional: false;
          field: CutField;
      };

export interface Level3JobDeps {
    fetcher?: typeof fetch;
    signal: AbortSignal;
    /** Receives each message; the second argument lists buffers that can move without a copy. */
    post: (message: Level3Message, transfer?: ArrayBuffer[]) => void;
    level3Url?: string;
    /**
     * Headers by object key. A published product never changes, so a cache may hold them for good; a
     * missing product is never stored, it may appear later. Omit to read every header again each job.
     */
    headerCache?: ExpiryCache<Level3Header>;
    /** Overrides for {@link NEXRAD_LIMITS} (tilts per moment, probe size). */
    limits?: Partial<NexradLimits>;
}

const MOMENT_ORDER = Object.keys(LEVEL3_PRODUCT_LETTER);

/**
 * When the product's cut started. The lowest tilt's "volume scan" time is its own start (the volume start for the first
 * scan, the extra scan's start under SAILS). Higher tilts only carry the volume start, so theirs comes from the
 * generation time less the usual lag.
 */
function scanStartOf(header: Level3Header, lowestTilt: boolean, deps: Level3JobDeps): number {
    if (lowestTilt) return header.volumeStartMs;
    const lag = deps.limits?.level3ProductLagMs ?? NEXRAD_LIMITS.level3ProductLagMs;
    return Math.max(header.volumeStartMs, header.generatedMs - lag);
}

/** `keyTime` is the volume id, or a SAILS scan's own start. */
async function readTilt(
    site: string,
    moment: string,
    product: string,
    keyTime: string,
    deps: Level3JobDeps,
): Promise<Level3Tilt | null> {
    const key = level3Key(site, product, keyTime);
    let header = deps.headerCache?.get(key) ?? null;
    if (!header) {
        const probeBytes = deps.limits?.level3ProbeBytes ?? NEXRAD_LIMITS.level3ProbeBytes;
        const fetcher = deps.fetcher ?? globalThis.fetch;
        const response = await fetcher(level3ObjectUrl(key, deps.level3Url ?? NEXRAD_LEVEL3_URL), {
            signal: deps.signal,
            headers: { Range: `bytes=0-${probeBytes - 1}` },
        });
        if (response.status === 404 || response.status === 403) return null;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        header = parseLevel3Header(new Uint8Array(await response.arrayBuffer()).subarray(0, probeBytes));
        if (!header) return null;
        deps.headerCache?.set(key, header);
    }
    return { moment, product, header, startMs: scanStartOf(header, product[1] === '0', deps) };
}

/** Every product Level III has for the volume, with its header. */
async function probeTilts(site: string, volumeId: string, deps: Level3JobDeps): Promise<Level3Tilt[]> {
    const tilts = deps.limits?.level3Tilts ?? NEXRAD_LIMITS.level3Tilts;
    const candidates = MOMENT_ORDER.flatMap((moment) =>
        Array.from({ length: tilts }, (_, tilt) => ({
            moment,
            product: `N${tilt}${LEVEL3_PRODUCT_LETTER[moment]}`,
        })),
    );
    const found = await Promise.all(
        candidates.map(({ moment, product }) => readTilt(site, moment, product, volumeId, deps)),
    );
    return found.filter((t): t is Level3Tilt => t !== null);
}

const summaryOf = ({
    id,
    nominalAngle,
    moments,
    paired,
    cuts,
    startMs,
}: ReturnType<typeof groupTilts>[number]): ElevationSummary => ({
    id,
    nominalAngle,
    moments,
    paired,
    cuts,
    ...(startMs !== undefined ? { startMs } : {}),
});

/** Post the volume's elevations (the card's list). */
export async function readLevel3Vcp(job: Level3Job, deps: Level3JobDeps): Promise<void> {
    const tilts = await probeTilts(job.site, job.volumeId, deps);
    if (!tilts.length) throw new Error('Level III has no products for this volume');
    deps.post({
        type: 'vcp',
        jobId: job.jobId,
        volumeId: job.volumeId,
        vcp: tilts[0].header.vcp,
        elevations: groupTilts(tilts).map(summaryOf),
        selected: null,
    });
}

/** Download the product and post it as the elevation's one revision, stamped with the cut's start. */
async function postProduct(
    job: Level3Job,
    tilt: Level3Tilt,
    keyTime: string,
    deps: Level3JobDeps,
    state: { bytesRead: number },
): Promise<void> {
    const moment = job.moments[0];
    const fetcher = deps.fetcher ?? globalThis.fetch;
    const response = await fetcher(
        level3ObjectUrl(level3Key(job.site, tilt.product, keyTime), deps.level3Url ?? NEXRAD_LEVEL3_URL),
        { signal: deps.signal },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    state.bytesRead += bytes.length;
    const { field } = decodeLevel3Radial(bytes, moment);
    if (tilt.startMs !== undefined) field.scanTimeMs = tilt.startMs;
    deps.post(
        {
            type: 'revision',
            jobId: job.jobId,
            volumeId: job.volumeId,
            elevationId: tilt.header.elevationNumber - 1,
            moment,
            component: 'B',
            revision: 1,
            provisional: false,
            field,
        },
        [field.data.buffer, field.azimuths.buffer, field.azimuthLut.buffer] as ArrayBuffer[],
    );
}

/** Download and decode the tilt of `job.moments[0]` nearest `job.elevation.angle`, or the SAILS scan `source.scan`. */
export async function runLevel3Job(
    job: Level3Job,
    deps: Level3JobDeps,
    state: { bytesRead: number },
): Promise<void> {
    const moment = job.moments[0];
    if (!(moment in LEVEL3_PRODUCT_LETTER)) throw new Error(`Level III has no ${moment}`);
    const scan = job.source?.kind === 'level3' ? job.source.scan : undefined;
    if (scan) {
        const tilt = await readTilt(job.site, moment, `N0${LEVEL3_PRODUCT_LETTER[moment]}`, scan, deps);
        if (!tilt) throw new Error(`Level III has no ${moment} for this scan`);
        await postProduct(job, tilt, scan, deps, state);
        return;
    }
    const tilts = await probeTilts(job.site, job.volumeId, deps);
    const groups = groupTilts(tilts);
    const target = 'angle' in job.elevation ? job.elevation.angle : 0;
    let chosen: { group: (typeof groups)[number]; tilt: Level3Tilt } | null = null;
    for (const group of groups) {
        const tilt = group.members.find((t) => t.moment === moment);
        if (
            tilt &&
            (!chosen ||
                Math.abs(group.nominalAngle - target) < Math.abs(chosen.group.nominalAngle - target) - 1e-9)
        )
            chosen = { group, tilt };
    }
    if (!chosen) throw new Error(`Level III has no ${moment}`);
    deps.post({
        type: 'vcp',
        jobId: job.jobId,
        volumeId: job.volumeId,
        vcp: chosen.tilt.header.vcp,
        elevations: groups.map(summaryOf),
        selected: chosen.group.id,
    });
    await postProduct(job, chosen.tilt, job.volumeId, deps, state);
}
