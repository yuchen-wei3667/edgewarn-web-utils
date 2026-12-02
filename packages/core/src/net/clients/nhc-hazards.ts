import { request } from './shared.ts';
import { TROPICAL_SOURCE_URL } from './nhc.ts';
import type { NHCClientConfig } from './nhc.ts';
import { normalizeUpstreamBaseUrl } from '../http-config.ts';

/**
 * NHC's wind speed probabilities and storm surge from the same tropical weather summary MapServer as the
 * cone (`TROPICAL_SOURCE_URL`), for every active storm at once:
 * - layers 30, 31 and 32, "Probabilistic Winds 34/50/64 kts": polygons of the chance of winds at least that
 *   strong over the next five days, one per band (`percentage` is `<5%`, `5-10%` … `>90%`);
 * - layer 22, "Boundary_Inun": the outline of the potential storm surge flooding map, and layers 24
 *   ("Image_Inun") and 28 ("Image_TMask", areas normally under water) as rasters, drawn with the
 *   service's own colours through {@link nhcSurgeImageUrl}.
 * The layer ids, names, fields and bands follow the service's description as read on 2 Dec 2026; the host
 * could not be reached from where this was written, so no answer was read and CORS was not checked.
 */

export type WindProbabilityThreshold = 34 | 50 | 64;

const PROBABILITY_LAYER: Readonly<Record<WindProbabilityThreshold, number>> = { 34: 30, 50: 31, 64: 32 };
const SURGE_BOUNDARY_LAYER = 22;
const SURGE_IMAGE_LAYER = 24;
const TIDAL_MASK_IMAGE_LAYER = 28;
const PAGE = 1000;

/** The service's bands and fill colours for the probability layers, lowest first. */
export const WIND_PROBABILITY_BANDS: readonly {
    label: string;
    minPct: number;
    maxPct: number;
    color: string | null;
}[] = [
    { label: '<5%', minPct: 0, maxPct: 5, color: null },
    { label: '5-10%', minPct: 5, maxPct: 10, color: '#267300' },
    { label: '10-20%', minPct: 10, maxPct: 20, color: '#38a800' },
    { label: '20-30%', minPct: 20, maxPct: 30, color: '#55ff00' },
    { label: '30-40%', minPct: 30, maxPct: 40, color: '#e6e600' },
    { label: '40-50%', minPct: 40, maxPct: 50, color: '#ffd37f' },
    { label: '50-60%', minPct: 50, maxPct: 60, color: '#e69800' },
    { label: '60-70%', minPct: 60, maxPct: 70, color: '#ffaa00' },
    { label: '70-80%', minPct: 70, maxPct: 80, color: '#e60000' },
    { label: '80-90%', minPct: 80, maxPct: 90, color: '#a83800' },
    { label: '>90%', minPct: 90, maxPct: 100, color: '#a900e6' },
];

export interface WindProbabilityProperties {
    thresholdKt: WindProbabilityThreshold;
    /** The band as the service labels it (`20-30%`). */
    label: string;
    minPct: number;
    maxPct: number;
    /** Fill colour of the band, null for the transparent `<5%`. */
    color: string | null;
    /** When NHC wrote the file, epoch ms, or null. */
    fileTimeMs: number | null;
}

export type WindProbabilityCollection = GeoJSON.FeatureCollection<
    GeoJSON.Polygon | GeoJSON.MultiPolygon,
    WindProbabilityProperties
>;
export type SurgeBoundaryCollection = GeoJSON.FeatureCollection<
    GeoJSON.Polygon | GeoJSON.MultiPolygon,
    Record<string, never>
>;

const POLYGONS = new Set(['Polygon', 'MultiPolygon']);

/** Every polygon of one layer, paged by object id; fails on any upstream error rather than answering empty. */
async function queryPolygons(
    layer: number,
    config: NHCClientConfig,
    signal?: AbortSignal,
): Promise<GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon>[]> {
    const baseUrl = normalizeUpstreamBaseUrl(config.baseUrl, TROPICAL_SOURCE_URL);
    const out: GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon>[] = [];
    for (let offset = 0; ;) {
        const params = new URLSearchParams({
            where: '1=1',
            outFields: '*',
            outSR: '4326',
            f: 'geojson',
            orderByFields: 'objectid ASC',
            resultOffset: String(offset),
            resultRecordCount: String(PAGE),
        });
        const response = await request(
            { timeoutMs: 15000, ...config },
            `${baseUrl}/${layer}/query?${params}`,
            { signal },
        );
        if (!response.ok) throw new Error(`NOAA tropical feed returned ${response.status}`);
        const data = await response.json();
        if (data.error || data.type !== 'FeatureCollection' || !Array.isArray(data.features))
            throw new Error('Invalid NOAA tropical response');
        for (const feature of data.features as GeoJSON.Feature[]) {
            if (!feature.geometry || !POLYGONS.has(feature.geometry.type))
                throw new Error('Unexpected NOAA tropical geometry');
            out.push(feature as GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon>);
        }
        if (!data.exceededTransferLimit && data.features.length < PAGE) break;
        if (!data.features.length || offset >= 10000) throw new Error('Incomplete NOAA tropical response');
        offset += data.features.length;
    }
    return out;
}

/** The band of a `percentage` value, or null for a value the service does not list. */
export function windProbabilityBand(label: unknown): (typeof WIND_PROBABILITY_BANDS)[number] | null {
    const text = typeof label === 'string' ? label.replace(/\s+/g, '') : '';
    return WIND_PROBABILITY_BANDS.find((b) => b.label === text) ?? null;
}

const lower = (props: GeoJSON.GeoJsonProperties) =>
    Object.fromEntries(Object.entries(props ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

/**
 * The chance of winds of at least `thresholdKt` over the next five days, as banded polygons, lowest band
 * first. With no active storm the layer is empty and so is the answer. Bands the service does not list
 * are left out.
 */
export async function fetchWindProbabilities(
    thresholdKt: WindProbabilityThreshold,
    signal?: AbortSignal,
    config: NHCClientConfig = {},
): Promise<WindProbabilityCollection> {
    const layer = PROBABILITY_LAYER[thresholdKt];
    if (layer === undefined) throw new RangeError(`No wind probabilities for ${thresholdKt} kt`);
    const features: WindProbabilityCollection['features'] = [];
    for (const f of await queryPolygons(layer, config, signal)) {
        const p = lower(f.properties);
        const band = windProbabilityBand(p.percentage);
        if (!band) continue;
        const fileTime = Number(p.idp_filedate);
        features.push({
            type: 'Feature',
            geometry: f.geometry,
            properties: {
                thresholdKt,
                label: band.label,
                minPct: band.minPct,
                maxPct: band.maxPct,
                color: band.color,
                fileTimeMs: p.idp_filedate == null || !Number.isFinite(fileTime) ? null : fileTime,
            },
        });
    }
    features.sort((a, b) => a.properties.minPct - b.properties.minPct);
    return { type: 'FeatureCollection', features };
}

/** Outline of the potential storm surge flooding map: where the surge raster has values. Empty with no storm. */
export async function fetchSurgeBoundary(
    signal?: AbortSignal,
    config: NHCClientConfig = {},
): Promise<SurgeBoundaryCollection> {
    const features = await queryPolygons(SURGE_BOUNDARY_LAYER, config, signal);
    return {
        type: 'FeatureCollection',
        features: features.map((f) => ({ type: 'Feature', geometry: f.geometry, properties: {} })),
    };
}

export interface SurgeImageOptions {
    /** MapServer URL or a proxy for it; defaults to `TROPICAL_SOURCE_URL`. */
    baseUrl?: string;
    /** Also draw the areas normally under water (the tidal mask). Defaults to true. */
    tidalMask?: boolean;
}

/**
 * A transparent PNG of the potential storm surge flooding, drawn by the MapServer's `export` for a
 * longitude-latitude box (EPSG:4326) at `width` × `height` pixels, for an image overlay. The image is
 * blank where there is no storm. The service caps images at 4096 pixels a side.
 */
export function nhcSurgeImageUrl(
    bounds: { west: number; south: number; east: number; north: number },
    width: number,
    height: number,
    opts: SurgeImageOptions = {},
): string {
    const { west, south, east, north } = bounds;
    if (![west, south, east, north].every(Number.isFinite) || !(east > west) || !(north > south))
        throw new RangeError('Not a longitude-latitude box');
    for (const n of [width, height])
        if (!Number.isInteger(n) || n < 1 || n > 4096)
            throw new RangeError('Image sides are 1 to 4096 pixels');
    const baseUrl = normalizeUpstreamBaseUrl(opts.baseUrl, TROPICAL_SOURCE_URL);
    const layers =
        opts.tidalMask === false ? [SURGE_IMAGE_LAYER] : [SURGE_IMAGE_LAYER, TIDAL_MASK_IMAGE_LAYER];
    const params = new URLSearchParams({
        bbox: [west, south, east, north].join(','),
        bboxSR: '4326',
        imageSR: '4326',
        size: `${width},${height}`,
        layers: `show:${layers.join(',')}`,
        format: 'png32',
        transparent: 'true',
        f: 'image',
    });
    return `${baseUrl}/export?${params}`;
}
