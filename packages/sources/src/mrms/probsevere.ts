import { dailyTimeListing } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import { listS3Pages } from '@edgewarn/web-utils/net';
import type { DataSourceEntry, S3Object } from '@edgewarn/web-utils/net';
import { MRMS_BUCKET_URL } from './listing.ts';

/**
 * NOAA/CIMSS ProbSevere storm objects in the MRMS bucket: one GeoJSON snapshot about every two minutes,
 * `ProbSevere/YYYYMMDD/MRMS_PROBSEVERE_YYYYMMDD_HHMMSS.json`, from 14 Oct 2020. Each feature is a storm
 * polygon with its predictors. Snapshots from about 20 UTC on 5 Aug 2025 carry ProbSevere v3 (`ProbSevere
 * 3.0`: separate hail, wind and tornado probabilities); older ones carry a single probability (`PS`).
 */

export const PROBSEVERE_ARCHIVE_START = '2020-10-14';
/** First UTC day with v3 snapshots; earlier hours of that day are still the older format. */
export const PROBSEVERE_V3_START = '2025-08-05';

export const PROBSEVERE_SOURCE: DataSourceEntry = {
    id: 'probsevere',
    label: 'ProbSevere storm objects',
    kind: 'mrms',
    provider: 'NOAA NCEP and UW-Madison CIMSS',
    origin: MRMS_BUCKET_URL,
    history: true,
    archiveStart: PROBSEVERE_ARCHIVE_START,
    archiveEnd: null,
    corsVerifiedOn: '2026-12-01',
    listing: 'daily',
    cadenceMs: 2 * 60_000,
    latencyMs: 90_000,
    attribution: 'NOAA/CIMSS ProbSevere via the AWS Open Data Registry',
};

/** One snapshot file. */
export interface ProbSevereFrame extends S3Object {
    /** Valid time from the file name, epoch ms. */
    timeMs: number;
}

const KEY_RE = /^ProbSevere\/(\d{8})\/MRMS_PROBSEVERE_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.json$/;

export function parseProbSevereKey(key: string, size = 0): ProbSevereFrame | null {
    const m = KEY_RE.exec(key);
    if (!m) return null;
    const [, dir, y, mo, d, h, mi, s] = m;
    if (dir !== `${y}${mo}${d}`) return null;
    const timeMs = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
    if (new Date(timeMs).getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59) return null;
    return { key, size, timeMs };
}

export const probSevereDayPrefix = (date: Date): string =>
    `ProbSevere/${date.toISOString().slice(0, 10).replace(/-/g, '')}/`;

export const probSevereUrl = (key: string, baseUrl = MRMS_BUCKET_URL): string => `${baseUrl}/${key}`;

export interface ProbSevereListingOptions {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    /** Bucket URL; defaults to the MRMS bucket. */
    baseUrl?: string;
}

/** Every snapshot of the UTC day holding `day`, oldest first. Days before the archive list nothing. */
export async function listProbSevereDay(
    day: Date,
    opts: ProbSevereListingOptions = {},
): Promise<ProbSevereFrame[]> {
    if (day.toISOString().slice(0, 10) < PROBSEVERE_ARCHIVE_START) return [];
    const frames: ProbSevereFrame[] = [];
    await listS3Pages(
        opts.baseUrl ?? MRMS_BUCKET_URL,
        { prefix: probSevereDayPrefix(day) },
        { fetcher: opts.fetcher, signal: opts.signal, label: 'ProbSevere' },
        (page) => {
            for (const o of page.objects) {
                const f = parseProbSevereKey(o.key, o.size);
                if (f) frames.push(f);
            }
        },
    );
    return frames.sort((a, b) => a.timeMs - b.timeMs);
}

export function probSevereTimeListing(opts: ProbSevereListingOptions = {}): TimeListing<ProbSevereFrame> {
    return dailyTimeListing({
        source: 'probsevere',
        listDay: (day, o) => listProbSevereDay(day, { ...opts, signal: o.signal ?? opts.signal }),
        timeOf: (f) => f.timeMs,
        idOf: (f) => f.key,
    });
}

/** One storm object. */
export interface ProbSevereObject {
    /** Object id; it follows the storm from snapshot to snapshot. */
    id: string;
    /** Probability of any severe weather in the next 60 minutes, percent. */
    probSevere: number | null;
    /** v3 only: probabilities of severe hail, severe wind and a tornado, percent. */
    probHail: number | null;
    probWind: number | null;
    probTor: number | null;
    /** Outer ring, `[lon, lat]`, closed. */
    ring: [number, number][];
    /** Area-weighted centre of the ring. */
    centroid: { lon: number; lat: number };
    /** Object area, km². */
    sizeKm2: number | null;
    /** Storm motion toward the east and toward the south, m/s. */
    motionEastMs: number | null;
    motionSouthMs: number | null;
    /** Maximum expected size of hail, inches. */
    meshIn: number | null;
    /** Every property as sent: numbers where the text is a number, the text otherwise. */
    attributes: Record<string, number | string>;
}

export interface ProbSevereSnapshot {
    /** `v3` for `ProbSevere 3.0` snapshots, `legacy` for the single-probability format. */
    version: 'v3' | 'legacy';
    product: string;
    validMs: number | null;
    productionMs: number | null;
    objects: ProbSevereObject[];
}

/** `20251130_000041 UTC` to epoch ms. */
function stamp(raw: unknown): number | null {
    const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(String(raw ?? '').trim());
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

function num(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string' || v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function centroidOf(ring: readonly [number, number][]): { lon: number; lat: number } {
    let a = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const cross = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
        a += cross;
        cx += (ring[j][0] + ring[i][0]) * cross;
        cy += (ring[j][1] + ring[i][1]) * cross;
    }
    if (Math.abs(a) < 1e-12) {
        const n = ring.length || 1;
        return {
            lon: ring.reduce((s, p) => s + p[0], 0) / n,
            lat: ring.reduce((s, p) => s + p[1], 0) / n,
        };
    }
    return { lon: cx / (3 * a), lat: cy / (3 * a) };
}

function outerRing(geometry: unknown): [number, number][] | null {
    const g = geometry as { type?: unknown; coordinates?: unknown } | null;
    const c = g?.coordinates;
    const ring =
        g?.type === 'Polygon' && Array.isArray(c)
            ? c[0]
            : g?.type === 'MultiPolygon' && Array.isArray(c)
              ? c[0]?.[0]
              : null;
    if (!Array.isArray(ring) || ring.length < 3) return null;
    const out: [number, number][] = [];
    for (const p of ring)
        if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number') out.push([p[0], p[1]]);
    if (out.length < 3) return null;
    const [first, last] = [out[0], out[out.length - 1]];
    if (first[0] !== last[0] || first[1] !== last[1]) out.push([first[0], first[1]]);
    return out;
}

/** A snapshot file's objects. Features without a polygon or an id are skipped. */
export function parseProbSevere(json: unknown): ProbSevereSnapshot {
    const doc = (json ?? {}) as Record<string, unknown>;
    const product = String(doc.product ?? '');
    const objects: ProbSevereObject[] = [];
    let sawV3 = /\b3(?:\.\d+)?\b/.test(product);
    for (const f of Array.isArray(doc.features) ? (doc.features as Record<string, unknown>[]) : []) {
        const p = (f?.properties ?? {}) as Record<string, unknown>;
        const ring = outerRing(f?.geometry);
        const id = p.ID ?? p.id;
        if (!ring || id === undefined || id === null || id === '') continue;
        const attributes: Record<string, number | string> = {};
        for (const [k, v] of Object.entries(p)) {
            const n = num(v);
            attributes[k] = n ?? String(v);
        }
        const v3 = 'ProbSevere' in p;
        sawV3 ||= v3;
        objects.push({
            id: String(id),
            probSevere: num(v3 ? p.ProbSevere : p.PS),
            probHail: num(p.ProbHail),
            probWind: num(p.ProbWind),
            probTor: num(p.ProbTor),
            ring,
            centroid: centroidOf(ring.slice(0, -1)),
            sizeKm2: num(p.SIZE),
            motionEastMs: num(p.MOTION_EAST),
            motionSouthMs: num(p.MOTION_SOUTH),
            meshIn: num(p.MESH),
            attributes,
        });
    }
    return {
        version: sawV3 ? 'v3' : 'legacy',
        product,
        validMs: stamp(doc.validTime),
        productionMs: stamp(doc.productionTime),
        objects,
    };
}

export async function fetchProbSevere(
    key: string,
    opts: ProbSevereListingOptions = {},
): Promise<ProbSevereSnapshot> {
    const fetcher = opts.fetcher ?? fetch;
    const response = await fetcher(probSevereUrl(key, opts.baseUrl), { signal: opts.signal });
    if (!response.ok) throw new Error(`ProbSevere request failed: HTTP ${response.status}`);
    return parseProbSevere(await response.json());
}

const M_PER_DEG_LAT = 111_320;

/**
 * An object's ring moved along its motion for `minutes` (negative for the past), on a local flat
 * approximation; good for the short leads ProbSevere's motion vectors are meant for.
 */
export function advectProbSevere(object: ProbSevereObject, minutes: number): [number, number][] {
    const east = (object.motionEastMs ?? 0) * minutes * 60;
    const north = -(object.motionSouthMs ?? 0) * minutes * 60;
    const dLat = north / M_PER_DEG_LAT;
    const dLon = east / (M_PER_DEG_LAT * Math.cos((object.centroid.lat * Math.PI) / 180));
    return object.ring.map(([lon, lat]) => [lon + dLon, lat + dLat]);
}
