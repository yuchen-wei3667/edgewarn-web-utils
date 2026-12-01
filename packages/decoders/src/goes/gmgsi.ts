import { Hdf5File, Hdf5FormatError } from './hdf5.ts';
import type { ByteSource } from './source.ts';

/**
 * GMGSI, NOAA's Global Mosaic of Geostationary Satellite Imagery: one global image an hour per channel on
 * a fixed Mercator grid, 4999 columns by 3000 rows, square pixels of 0.072009 degrees of longitude, from
 * 180°W eastward and about 72.7° north to 72.7° south. Values are display counts 0 to 255, not radiances or
 * temperatures. The grid constants were fitted to the `lat` and `lon` arrays of files from 2025 and 2026
 * (both naming styles carry the same grid); a pixel's centre comes within 1e-5 degrees of them.
 */

export const GMGSI_COLS = 4999;
export const GMGSI_ROWS = 3000;
/** Pixel size: degrees of longitude, and of Mercator latitude at the equator. */
export const GMGSI_STEP_DEG = 0.07200896;
/** Longitude of the centre of column 0. */
export const GMGSI_WEST_LON = -180.00039;
/** Row whose centre lies on the equator. */
export const GMGSI_EQUATOR_ROW = 1499;
/** Fill value in the files. */
export const GMGSI_FILL = -9999;

const RAD = Math.PI / 180;
const STEP_RAD = GMGSI_STEP_DEG * RAD;

/** Longitude of a column's centre (fractional columns allowed), wrapped to [-180, 180). */
export function gmgsiLonOfCol(col: number): number {
    const lon = GMGSI_WEST_LON + col * GMGSI_STEP_DEG;
    return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Fractional column of a longitude, from -0.5 to 4998.5 across the image (a point in the sliver at the seam falls just outside). */
export function gmgsiColOfLon(lon: number): number {
    const around = 360 / GMGSI_STEP_DEG; // 4999.375 columns would close the circle
    const col = ((((lon - GMGSI_WEST_LON) % 360) + 360) % 360) / GMGSI_STEP_DEG;
    // The image stops 0.375 of a column short of closing; points in that gap go to the nearer edge.
    return col > GMGSI_COLS - 0.5 + (around - GMGSI_COLS) / 2 ? col - around : col;
}

/** Latitude of a row's centre (fractional rows allowed). */
export function gmgsiLatOfRow(row: number): number {
    return Math.atan(Math.sinh((GMGSI_EQUATOR_ROW - row) * STEP_RAD)) / RAD;
}

/** Fractional row of a latitude; outside 0 to 2999 beyond the image's poleward edges. */
export function gmgsiRowOfLat(lat: number): number {
    const y = Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2));
    return GMGSI_EQUATOR_ROW - y / STEP_RAD;
}

/** Northern and southern edge of the image (outer edges of rows 0 and 2999). */
export const GMGSI_MAX_LAT = gmgsiLatOfRow(-0.5);
export const GMGSI_MIN_LAT = gmgsiLatOfRow(GMGSI_ROWS - 0.5);

/** One decoded image, rows north to south. */
export interface GmgsiImage {
    width: number;
    height: number;
    /** Counts 0 to 255, row-major; NaN where the file holds its fill value. */
    values: Float32Array;
}

/** The count at the pixel holding a point, or null off the image or at a fill pixel. */
export function gmgsiValueAt(image: GmgsiImage, lon: number, lat: number): number | null {
    const c = Math.round(gmgsiColOfLon(lon));
    const r = Math.round(gmgsiRowOfLat(lat));
    if (!(c >= 0 && c < image.width && r >= 0 && r < image.height)) return null;
    const v = image.values[r * image.width + c];
    return Number.isNaN(v) ? null : v;
}

/** Read the `data` variable of a GMGSI file. Throws when the file is not on the GMGSI grid. */
export async function readGmgsi(source: ByteSource, signal?: AbortSignal): Promise<GmgsiImage> {
    const file = await Hdf5File.open(source);
    const address = (await file.links()).get('data');
    if (address === undefined) throw new Hdf5FormatError('The file has no GMGSI data variable');
    const ds = await file.dataset(address);
    const dims = ds.dims;
    const plane = dims.length === 3 && dims[0] === 1;
    if (!(plane || dims.length === 2) || dims.at(-2) !== GMGSI_ROWS || dims.at(-1) !== GMGSI_COLS) {
        throw new Hdf5FormatError(`GMGSI data is ${dims.join('x')}, not ${GMGSI_ROWS}x${GMGSI_COLS}`);
    }
    const values = await file.floats(ds, plane ? 0 : undefined, signal);
    for (let i = 0; i < values.length; i++) if (values[i] === GMGSI_FILL) values[i] = Number.NaN;
    return { width: GMGSI_COLS, height: GMGSI_ROWS, values };
}
