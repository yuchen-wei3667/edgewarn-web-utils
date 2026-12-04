/**
 * Distances on a 6371.0088 km sphere and a local azimuthal equidistant frame in km. Every distance test runs
 * through these, so all sites and browsers measure the same way.
 */
import { EARTH_R_KM } from './thresholds.ts';

const RAD = Math.PI / 180;

/** [lon, lat], GeoJSON order. */
export type LonLat = readonly [number, number];

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const dLat = (lat2 - lat1) * RAD;
    const dLon = (lon2 - lon1) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from point 1 to point 2, degrees clockwise from north in [0, 360). */
export function initialBearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const p1 = lat1 * RAD;
    const p2 = lat2 * RAD;
    const dLon = (lon2 - lon1) * RAD;
    const y = Math.sin(dLon) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLon);
    return (((Math.atan2(y, x) / RAD) % 360) + 360) % 360;
}

/** Azimuthal equidistant frame centred on (lat0, lon0): x east, y north, km. Distances from the centre are exact. */
export interface LocalFrame {
    readonly lat0: number;
    readonly lon0: number;
    toXY(lat: number, lon: number): [number, number];
    toLatLon(x: number, y: number): [number, number];
}

export function localFrame(lat0: number, lon0: number): LocalFrame {
    const p0 = lat0 * RAD;
    const sinP0 = Math.sin(p0);
    const cosP0 = Math.cos(p0);
    return {
        lat0,
        lon0,
        toXY(lat, lon) {
            const d = haversineKm(lat0, lon0, lat, lon);
            if (d === 0) return [0, 0];
            const az = initialBearingDeg(lat0, lon0, lat, lon) * RAD;
            return [d * Math.sin(az), d * Math.cos(az)];
        },
        toLatLon(x, y) {
            const c = Math.hypot(x, y) / EARTH_R_KM;
            if (c === 0) return [lat0, lon0];
            const az = Math.atan2(x, y);
            const lat = Math.asin(sinP0 * Math.cos(c) + cosP0 * Math.sin(c) * Math.cos(az));
            const lon =
                lon0 * RAD +
                Math.atan2(Math.sin(az) * Math.sin(c) * cosP0, Math.cos(c) - sinP0 * Math.sin(lat));
            return [lat / RAD, ((((lon / RAD + 540) % 360) + 360) % 360) - 180];
        },
    };
}

/** A polygon in a local frame: interleaved x, y in km, with its bounding box. */
export interface LocalPolygon {
    readonly frame: LocalFrame;
    readonly xy: Float64Array;
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
}

export function localPolygon(frame: LocalFrame, xy: Float64Array): LocalPolygon {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < xy.length; i += 2) {
        minX = Math.min(minX, xy[i]);
        maxX = Math.max(maxX, xy[i]);
        minY = Math.min(minY, xy[i + 1]);
        maxY = Math.max(maxY, xy[i + 1]);
    }
    return { frame, xy, minX, maxX, minY, maxY };
}

/** A lat/lon ring ([lon, lat] pairs) in `frame`. A closing vertex equal to the first is dropped. */
export function ringToLocal(frame: LocalFrame, ring: readonly LonLat[]): LocalPolygon {
    let n = ring.length;
    if (n > 1 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1]) n--;
    const xy = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
        const [x, y] = frame.toXY(ring[i][1], ring[i][0]);
        xy[i * 2] = x;
        xy[i * 2 + 1] = y;
    }
    return localPolygon(frame, xy);
}

const DISK_SIDES = 32;

/** A disk of radius `r` km around (cx, cy), as a polygon that contains the circle (vertices just outside it). */
export function disk(frame: LocalFrame, cx: number, cy: number, r: number, sides = DISK_SIDES): LocalPolygon {
    const outer = r / Math.cos(Math.PI / sides);
    const xy = new Float64Array(sides * 2);
    for (let i = 0; i < sides; i++) {
        const a = (2 * Math.PI * i) / sides;
        xy[i * 2] = cx + outer * Math.cos(a);
        xy[i * 2 + 1] = cy + outer * Math.sin(a);
    }
    return localPolygon(frame, xy);
}

const EDGE_EPS_KM = 1e-9;

function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Ray casting. With `edgeInside`, a point on the boundary counts as inside. */
export function pointInPolygon(poly: LocalPolygon, px: number, py: number, edgeInside = true): boolean {
    if (px < poly.minX - EDGE_EPS_KM || px > poly.maxX + EDGE_EPS_KM) return false;
    if (py < poly.minY - EDGE_EPS_KM || py > poly.maxY + EDGE_EPS_KM) return false;
    const xy = poly.xy;
    const n = xy.length / 2;
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = xy[i * 2];
        const yi = xy[i * 2 + 1];
        const xj = xy[j * 2];
        const yj = xy[j * 2 + 1];
        if (distanceToSegment(px, py, xi, yi, xj, yj) <= EDGE_EPS_KM) return edgeInside;
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

/** 0 inside (edge included), else the distance to the nearest edge, km. */
export function distanceToPolygonKm(poly: LocalPolygon, px: number, py: number): number {
    if (pointInPolygon(poly, px, py, true)) return 0;
    const xy = poly.xy;
    const n = xy.length / 2;
    let best = Infinity;
    for (let i = 0, j = n - 1; i < n; j = i++)
        best = Math.min(best, distanceToSegment(px, py, xy[j * 2], xy[j * 2 + 1], xy[i * 2], xy[i * 2 + 1]));
    return best;
}

/** Convex hull (monotone chain) of interleaved points, counter-clockwise. */
export function convexHull(points: ArrayLike<number>): Float64Array {
    const n = points.length / 2;
    const idx = Array.from({ length: n }, (_, i) => i).sort(
        (a, b) => points[a * 2] - points[b * 2] || points[a * 2 + 1] - points[b * 2 + 1],
    );
    if (n < 3) return Float64Array.from(idx.flatMap((i) => [points[i * 2], points[i * 2 + 1]]));
    const cross = (o: number, a: number, b: number) =>
        (points[a * 2] - points[o * 2]) * (points[b * 2 + 1] - points[o * 2 + 1]) -
        (points[a * 2 + 1] - points[o * 2 + 1]) * (points[b * 2] - points[o * 2]);
    const lower: number[] = [];
    for (const i of idx) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0)
            lower.pop();
        lower.push(i);
    }
    const upper: number[] = [];
    for (let k = idx.length - 1; k >= 0; k--) {
        const i = idx[k];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0)
            upper.pop();
        upper.push(i);
    }
    const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
    return Float64Array.from(hull.flatMap((i) => [points[i * 2], points[i * 2 + 1]]));
}

const DILATE_SIDES = 16;

/**
 * The polygon's convex hull grown by `r` km: the hull of every vertex plus a circle of radius r around it, each
 * circle drawn just outside the true circle. Exact for convex shapes; a concave footprint is covered by its hull.
 */
export function dilate(poly: LocalPolygon, r: number): LocalPolygon {
    if (r <= 0) return localPolygon(poly.frame, convexHull(poly.xy));
    const outer = r / Math.cos(Math.PI / DILATE_SIDES);
    const n = poly.xy.length / 2;
    const pts = new Float64Array(n * DILATE_SIDES * 2);
    let k = 0;
    for (let i = 0; i < n; i++)
        for (let s = 0; s < DILATE_SIDES; s++) {
            const a = (2 * Math.PI * s) / DILATE_SIDES;
            pts[k++] = poly.xy[i * 2] + outer * Math.cos(a);
            pts[k++] = poly.xy[i * 2 + 1] + outer * Math.sin(a);
        }
    return localPolygon(poly.frame, convexHull(pts));
}
