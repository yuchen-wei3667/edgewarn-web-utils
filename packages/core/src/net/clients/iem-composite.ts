import { IEM_BASE_URL } from './iem-asos.ts';
import type { DataSourceEntry } from '../data-sources.ts';

/**
 * The Iowa Environmental Mesonet's national NEXRAD base reflectivity mosaics: one 8-bit palette PNG every
 * five minutes in plain latitude-longitude (EPSG:4326), with a world file beside it. `n0q` is the
 * 0.5 dBZ mosaic (since 13 Nov 2010 16:25 UTC; built from the N0B product since April 2022); `n0r` the
 * 5 dBZ one (backfilled to 1 Jan 1995; derived from `n0q` since May 2021). A pixel's palette index is its
 * value: decode the PNG with `decodeIndexedPng` from `/nexrad` and map indices with
 * {@link iemCompositeValue}. IEM marks no "no data": blocked beams and areas off the network read as index 0.
 *
 * The URL patterns, sizes, start dates and value tables follow IEM's documentation (`/docs/nexrad_mosaic`
 * and `/GIS/rasters.php`, read 2 Dec 2026). The host could not be reached from where this was written, so
 * the world-file name (`.wld` beside the PNG) and the grid corner in {@link iemCompositeGrid} were not read
 * from a file, and the site was not checked for CORS: prefer the world file's numbers when it loads.
 */

export type IemCompositeProduct = 'n0q' | 'n0r';

const FIVE_MIN = 300_000;

/** First image of each mosaic, epoch ms. */
export const IEM_COMPOSITE_START: Readonly<Record<IemCompositeProduct, number>> = {
    n0q: Date.UTC(2010, 10, 13, 16, 25),
    n0r: Date.UTC(1995, 0, 1),
};

/** The mosaic in the source registry. */
export const IEM_COMPOSITE_SOURCE: DataSourceEntry = {
    id: 'iem-nexrad-composite',
    label: 'IEM NEXRAD reflectivity mosaic',
    kind: 'radar',
    provider: 'Iowa Environmental Mesonet',
    origin: IEM_BASE_URL,
    history: true,
    archiveStart: '1995-01-01',
    archiveEnd: null,
    corsVerifiedOn: null,
    listing: 'query',
    cadenceMs: FIVE_MIN,
    latencyMs: 5 * 60_000,
    attribution: 'Iowa Environmental Mesonet, Iowa State University',
};

const check = (product: string): IemCompositeProduct => {
    if (product !== 'n0q' && product !== 'n0r') throw new RangeError(`Unknown IEM mosaic: ${product}`);
    return product;
};

/** The image time at or before `timeMs` (images are on minutes divisible by five). */
export const iemCompositeTime = (timeMs: number): number => Math.floor(timeMs / FIVE_MIN) * FIVE_MIN;

/**
 * Archive image at or before `timeMs`:
 * `/archive/data/YYYY/MM/DD/GIS/uscomp/n0q_YYYYMMDDHHMM.png`. Times before the mosaic starts throw.
 */
export function iemCompositeUrl(
    product: IemCompositeProduct,
    timeMs: number,
    baseUrl = IEM_BASE_URL,
): string {
    check(product);
    const t = iemCompositeTime(timeMs);
    if (!Number.isFinite(t) || t < IEM_COMPOSITE_START[product])
        throw new RangeError(
            `No ${product} mosaic before ${new Date(IEM_COMPOSITE_START[product]).toISOString()}`,
        );
    const iso = new Date(t).toISOString();
    const day = `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
    const stamp = iso.slice(0, 16).replace(/[-T:]/g, '');
    return `${baseUrl}/archive/data/${day}/GIS/uscomp/${product}_${stamp}.png`;
}

/** The newest image (`n0q_0.png`); IEM keeps the ten newest as `_0` to `_9`. */
export function iemCompositeLatestUrl(product: IemCompositeProduct, baseUrl = IEM_BASE_URL, age = 0): string {
    check(product);
    if (!Number.isInteger(age) || age < 0 || age > 9) throw new RangeError('IEM keeps the ten newest images');
    return `${baseUrl}/data/gis/images/4326/USCOMP/${product}_${age}.png`;
}

/** The world file beside an image: the same name ending `.wld` (not checked against the site). */
export const iemWorldFileUrl = (pngUrl: string): string => pngUrl.replace(/\.png$/, '.wld');

/** A grid in latitude-longitude: edges of the image and the size of a pixel, degrees. */
export interface IemCompositeGrid {
    west: number;
    north: number;
    east: number;
    south: number;
    /** Pixel size, degrees. */
    stepDeg: number;
    width: number;
    height: number;
}

/**
 * Read a world file (six lines: x size, two rotations, y size, then the centre of the top-left pixel) into
 * the image's edges. Throws for a rotated or malformed file.
 */
export function parseWorldFile(text: string, width: number, height: number): IemCompositeGrid {
    const v = text.trim().split(/\s+/).map(Number);
    if (v.length !== 6 || v.some((x) => !Number.isFinite(x))) throw new Error('Not a world file');
    const [dx, ry, rx, dy, cx, cy] = v;
    if (ry !== 0 || rx !== 0 || dx <= 0 || dy >= 0 || Math.abs(dx + dy) > 1e-9)
        throw new Error('The world file is rotated or not square');
    const west = cx - dx / 2;
    const north = cy - dy / 2;
    return { west, north, east: west + dx * width, south: north + dy * height, stepDeg: dx, width, height };
}

/** 8 Aug 2014: `n0q` grew one degree east and south. */
const N0Q_WIDER = Date.UTC(2014, 7, 8);

/**
 * The grid of a mosaic at `timeMs` from IEM's stated sizes (`n0q` 12000 × 5200 at 0.005°, 12200 × 5400
 * after 8 Aug 2014; `n0r` 6000 × 2600 at 0.01°) and a top-left corner of 126° W, 50° N, which these
 * notes did not read from a world file. Use {@link parseWorldFile} when the `.wld` can be read.
 */
export function iemCompositeGrid(product: IemCompositeProduct, timeMs: number): IemCompositeGrid {
    check(product);
    const [stepDeg, width, height] =
        product === 'n0r'
            ? [0.01, 6000, 2600]
            : timeMs >= N0Q_WIDER
              ? [0.005, 12200, 5400]
              : [0.005, 12000, 5200];
    return {
        west: -126,
        north: 50,
        east: -126 + stepDeg * width,
        south: 50 - stepDeg * height,
        stepDeg,
        width,
        height,
    };
}

/**
 * A pixel's value in dBZ from its palette index: `n0q` is -32 dBZ at index 1 in 0.5 dB steps (index 255
 * is 95 dBZ); `n0r` is -30 dBZ at index 1 in 5 dB steps. Index 0 is missing (null).
 */
export function iemCompositeValue(product: IemCompositeProduct, index: number): number | null {
    check(product);
    if (!Number.isInteger(index) || index < 1 || index > 255) return null;
    return product === 'n0q' ? -32 + 0.5 * (index - 1) : -30 + 5 * (index - 1);
}
