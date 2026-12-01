import type { WindSampler } from './trajectory.ts';

/**
 * Evenly spaced streamlines of a wind field over a lat/lon box (after Jobard and Lefer, 1997): lines are
 * traced both ways from seeds on a regular grid and stop where they come too close to another line, leave
 * the box, run into calm or missing wind, or close on themselves. Distances are kilometres on a local
 * flat approximation, so spacing holds at any latitude. The wind comes from a {@link WindSampler} (east
 * and north components, read at time 0), such as `gridWindSampler` over a model level.
 */

export interface StreamlineBounds {
    west: number;
    south: number;
    east: number;
    north: number;
}

export interface StreamlineOptions {
    /** Distance between neighbouring lines, km. Default 75. */
    separationKm?: number;
    /** A line stops when it comes closer than this fraction of the separation to another. Default 0.5. */
    stopRatio?: number;
    /** Integration step, km. Default a fifth of the separation. */
    stepKm?: number;
    /** Points per direction from a seed, at most. Default 400. */
    maxPoints?: number;
    /** Lines with fewer points are dropped. Default 6. */
    minPoints?: number;
    /** Wind below this speed (m/s) counts as calm and ends a line. Default 0.1. */
    calmMs?: number;
    /** Most lines to return. Default 2000. */
    maxLines?: number;
}

export interface Streamline {
    /** In the direction of the flow. */
    points: { lat: number; lon: number }[];
    /** Wind speed at each point, m/s. */
    speeds: number[];
}

const KM_PER_DEG = 111.32;
const D2R = Math.PI / 180;

/** Distance between two nearby points, km, on a plane tangent at their mean latitude. */
const kmBetween = (lat1: number, lon1: number, lat2: number, lon2: number): number =>
    Math.hypot((lat2 - lat1) * KM_PER_DEG, (lon2 - lon1) * KM_PER_DEG * Math.cos(((lat1 + lat2) / 2) * D2R));

/** A spatial hash of placed points, bucketed so a search of `size` km reaches only the next bucket. */
class Occupancy {
    private readonly cells = new Map<string, { lat: number; lon: number; line: number; index: number }[]>();
    private readonly latStep: number;
    private readonly lonStep: number;

    /** `cosMin`: the smallest cosine of latitude in the area, where a degree of longitude is shortest. */
    constructor(size: number, cosMin: number) {
        this.latStep = size / KM_PER_DEG;
        this.lonStep = size / (KM_PER_DEG * cosMin);
    }

    add(lat: number, lon: number, line: number, index: number): void {
        const key = `${Math.floor(lat / this.latStep)},${Math.floor(lon / this.lonStep)}`;
        let list = this.cells.get(key);
        if (!list) this.cells.set(key, (list = []));
        list.push({ lat, lon, line, index });
    }

    /**
     * True when a point of another line, or of `line` more than `skip` points away from `index`, is within
     * `d` km (`d` no more than the bucket size).
     */
    near(lat: number, lon: number, d: number, line = -1, index = 0, skip = 0): boolean {
        const ci = Math.floor(lat / this.latStep);
        const cj = Math.floor(lon / this.lonStep);
        for (let i = ci - 1; i <= ci + 1; i++)
            for (let j = cj - 1; j <= cj + 1; j++)
                for (const p of this.cells.get(`${i},${j}`) ?? []) {
                    if (p.line === line && Math.abs(p.index - index) <= skip) continue;
                    if (kmBetween(lat, lon, p.lat, p.lon) < d) return true;
                }
        return false;
    }
}

/** Evenly spaced streamlines over `bounds`. Lines come in seeding order, south-west first. */
export function streamlines(
    wind: WindSampler,
    bounds: StreamlineBounds,
    options: StreamlineOptions = {},
): Streamline[] {
    const sep = options.separationKm ?? 75;
    if (!(sep > 0)) throw new RangeError('Streamline separation must be positive');
    if (!(bounds.east > bounds.west && bounds.north > bounds.south))
        throw new RangeError('Empty streamline box');
    const stop = sep * (options.stopRatio ?? 0.5);
    const step = options.stepKm ?? sep / 5;
    const maxPoints = options.maxPoints ?? 400;
    const minPoints = options.minPoints ?? 6;
    const calm = options.calmMs ?? 0.1;
    const maxLines = options.maxLines ?? 2000;
    const cosMin = Math.max(Math.min(Math.cos(bounds.south * D2R), Math.cos(bounds.north * D2R)), 0.05);
    const inside = (lat: number, lon: number) =>
        lat >= bounds.south && lat <= bounds.north && lon >= bounds.west && lon <= bounds.east;
    const grid = new Occupancy(sep, cosMin);

    const sample = (lat: number, lon: number) => {
        if (!inside(lat, lon)) return null;
        const w = wind(lat, lon, 0);
        if (!w || !Number.isFinite(w.u) || !Number.isFinite(w.v)) return null;
        const speed = Math.hypot(w.u, w.v);
        return speed < calm ? null : { du: w.u / speed, dv: w.v / speed, speed };
    };
    /** One step of `sign * step` km along the flow (midpoint rule), or null where the line must end. */
    const advance = (lat: number, lon: number, sign: number) => {
        const a = sample(lat, lon);
        if (!a) return null;
        const h = (sign * step) / KM_PER_DEG;
        const midLat = lat + 0.5 * h * a.dv;
        const midLon = lon + (0.5 * h * a.du) / Math.cos(lat * D2R);
        const b = sample(midLat, midLon);
        if (!b) return null;
        const nLat = lat + h * b.dv;
        const nLon = lon + (h * b.du) / Math.cos(midLat * D2R);
        const c = sample(nLat, nLon);
        return c ? { lat: nLat, lon: nLon, speed: c.speed } : null;
    };

    const lines: Streamline[] = [];
    const ownSkip = Math.ceil((2 * stop) / step);
    const trace = (lat0: number, lon0: number, id: number): Streamline | null => {
        const first = sample(lat0, lon0);
        if (!first) return null;
        // Points carry a running index: backward points get negative ones so both halves share the line's id.
        const halves: { lat: number; lon: number; speed: number }[][] = [[], []];
        const own = new Occupancy(sep, cosMin);
        own.add(lat0, lon0, id, 0);
        for (const [half, sign] of [
            [0, 1],
            [1, -1],
        ] as const) {
            let lat = lat0;
            let lon = lon0;
            for (let n = 1; n <= maxPoints; n++) {
                const next = advance(lat, lon, sign);
                if (!next) break;
                const index = sign * n;
                if (grid.near(next.lat, next.lon, stop)) break;
                // A loop: back near an earlier stretch of the same line.
                if (own.near(next.lat, next.lon, stop, id, index, ownSkip)) break;
                own.add(next.lat, next.lon, id, index);
                halves[half].push(next);
                lat = next.lat;
                lon = next.lon;
            }
        }
        const ordered = [...halves[1].reverse(), { lat: lat0, lon: lon0, speed: first.speed }, ...halves[0]];
        if (ordered.length < minPoints) return null;
        return {
            points: ordered.map(({ lat, lon }) => ({ lat, lon })),
            speeds: ordered.map((p) => p.speed),
        };
    };

    const dLat = sep / KM_PER_DEG;
    for (let lat = bounds.south + dLat / 2; lat <= bounds.north && lines.length < maxLines; lat += dLat) {
        const dLon = sep / (KM_PER_DEG * Math.max(Math.cos(lat * D2R), 0.05));
        for (let lon = bounds.west + dLon / 2; lon <= bounds.east && lines.length < maxLines; lon += dLon) {
            // A little under the separation, so a seed one spacing from a line still starts.
            if (grid.near(lat, lon, 0.95 * sep)) continue;
            const line = trace(lat, lon, lines.length);
            if (!line) continue;
            line.points.forEach((q, k) => grid.add(q.lat, q.lon, lines.length, k));
            lines.push(line);
        }
    }
    return lines;
}
