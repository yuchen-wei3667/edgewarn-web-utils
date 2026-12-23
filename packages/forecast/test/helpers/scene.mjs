/**
 * Scenes for the forecast tests. Positions come from 3-D vectors on the sphere, not from the package's haversine or
 * azimuth formulas, so an expected distance or time never comes from the code under test.
 */
import { contextFromArrays, freshState, PointPerimeter, validatePolicy } from '../../dist/index.js';

export const R_KM = 6371.0088; // IUGG mean radius
export const MIN = 60_000;
export const T0 = Date.UTC(2026, 4, 20, 21, 0); // 16:00 CDT: daytime at the default site

const RAD = Math.PI / 180;
const vec = ([lat, lon]) => [
    Math.cos(lat * RAD) * Math.cos(lon * RAD),
    Math.cos(lat * RAD) * Math.sin(lon * RAD),
    Math.sin(lat * RAD),
];

/** Great-circle distance, km, from the angle between two unit vectors. */
export function vectorDistanceKm(a, b) {
    const [p, q] = [vec(a), vec(b)];
    const cross = [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    return R_KM * Math.atan2(Math.hypot(...cross), p[0] * q[0] + p[1] * q[1] + p[2] * q[2]);
}

/** [lat, lon] reached by leaving `origin` along the great circle toward (east, north) for hypot(east, north) km. */
export function offset([lat, lon], east, north) {
    const d = Math.hypot(east, north);
    if (d === 0) return [lat, lon];
    const up = vec([lat, lon]);
    const e = [-Math.sin(lon * RAD), Math.cos(lon * RAD), 0];
    const n = [-Math.sin(lat * RAD) * Math.cos(lon * RAD), -Math.sin(lat * RAD) * Math.sin(lon * RAD), Math.cos(lat * RAD)];
    const c = d / R_KM;
    const p = up.map((u, i) => u * Math.cos(c) + ((e[i] * east + n[i] * north) / d) * Math.sin(c));
    return [Math.asin(p[2]) / RAD, Math.atan2(p[1], p[0]) / RAD];
}

/** (east, north) km points around `origin` as a GeoJSON [lon, lat] ring. */
export const ringAround = (origin, points) =>
    points.map(([e, n]) => {
        const [lat, lon] = offset(origin, e, n);
        return [lon, lat];
    });

export const square = (h) => [
    [-h, -h],
    [h, -h],
    [h, h],
    [-h, h],
];

export const SITE = {
    siteId: 's1',
    lat: 35,
    lon: -97.5,
    coreMi: 10,
    ugc: ['OKC109', 'OKZ025'],
    rfc: 'ABRFC',
    reachId: null,
    reachGeometry: null,
    floodplain: false,
    gaugeIds: [],
    city100kKm: 10,
};

/** 0.01° cells, 0.7° each way, with a cell centre exactly on the site. */
export const gridAt = ({ lat, lon }) => ({ lat0: lat + 0.7, lon0: lon - 0.7, dLat: -0.01, dLon: 0.01, rows: 141, cols: 141 });
export const GRID = gridAt(SITE);

/** A field over `spec`: `base`, overwritten by each spot's `value` within `radiusKm` of `at` ([lat, lon]). */
export function field(base, spots = [], spec = GRID) {
    const out = new Float32Array(spec.rows * spec.cols).fill(base);
    for (const s of spots)
        for (let i = 0; i < out.length; i++) {
            const centre = [spec.lat0 + Math.floor(i / spec.cols) * spec.dLat, spec.lon0 + (i % spec.cols) * spec.dLon];
            if (vectorDistanceKm(centre, s.at) <= s.radiusKm) out[i] = s.value;
        }
    return out;
}

/** One RRFS frame; by default no instability. */
export const rrfsFrame = (validTime, over = {}, spec = GRID) => ({
    validTime,
    fields: Object.fromEntries(
        Object.entries({ mlcape: 0, mucape: 0, lfc_m: NaN, pbl_m: 1000, conv10m: 0, wbz_km_agl: 3, ...over }).map(
            ([k, v]) => [k, typeof v === 'number' ? field(v, [], spec) : v],
        ),
    ),
});

/**
 * A storm whose centroid is (east, north) km from `site`, moving at (uMs, vMs), with a polygon given in km around
 * its own centroid and an exactly linear three-scan track.
 */
export function storm(id, { site = SITE, east, north = 0, uMs = 0, vMs = 0, polygon = square(5), time = T0, ...rest }) {
    const centre = offset([site.lat, site.lon], east, north);
    const track = [-4, -2, 0].map((m) => {
        const [lat, lon] = offset(centre, uMs * 0.06 * m, vMs * 0.06 * m);
        return { time: time + m * MIN, lat, lon };
    });
    return { id, lineageRoot: `root-${id}`, lat: centre[0], lon: centre[1], polygon: ringAround(centre, polygon), uMs, vMs, track, ...rest };
}

/** A CAP product with every tag empty. */
export const product = (phen, sig, over = {}) => ({
    key: `KOUN.${phen}.${sig}.0001`,
    event: `${phen}.${sig}`,
    phen,
    sig,
    action: 'NEW',
    expires: T0 + 30 * MIN,
    polygon: ringAround([SITE.lat, SITE.lon], square(10)),
    ugc: [],
    tornadoDetection: null,
    tornadoDamageThreat: null,
    thunderstormDamageThreat: null,
    flashFloodDetection: null,
    flashFloodDamageThreat: null,
    hailThreat: null,
    windThreat: null,
    maxWindGustMph: null,
    maxHailSizeIn: null,
    ...over,
});

export const policy = validatePolicy();
/** No position or motion spread: every realization follows the reported motion, so times follow from d = v·t. */
export const exact = validatePolicy({ sigma0Km: 0, sigmaVFloorMs: 1e-9 });

export function context(parts = {}, { site = SITE, cycleTime = T0, policy: p = policy } = {}) {
    const grid = parts.grid ?? gridAt(site);
    return contextFromArrays({ cycleTime, grid, rrfs: [rrfsFrame(cycleTime, {}, grid)], sites: [site], policy: p, ...parts });
}

/** A PointPerimeter over a fresh context. */
export function perimeter(parts = {}, { site = SITE, state = freshState(), policy: p = policy, cycleTime = T0 } = {}) {
    return new PointPerimeter(site, context(parts, { site, cycleTime, policy: p }), state, p);
}

export const hazardOf = (evaluation, name) => evaluation.threat.hazards.find((h) => h.hazard === name);
