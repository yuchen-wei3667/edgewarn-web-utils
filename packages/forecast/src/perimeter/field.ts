/**
 * Shared grids, read-only. Core serves each field as float16 tiles (8-bit for SPT categories) covering the
 * search windows of the user's sites; a FieldView decodes on read. Typed arrays can't be frozen, so read-only is
 * enforced by this interface, not by the array.
 */
import { F16_TABLE } from './f16.ts';
import { pointInPolygon, type LocalPolygon } from './geometry.ts';

/** Storage per field. Thresholds on the field are written in the same unit. */
export interface FieldEncoding {
    readonly kind: 'f16' | 'u8'; // u8 only for SPT categories
    readonly unit: string; // stored unit; thresholds use it too
}

/** Maps lat/lon to cells of a grid: MRMS lat/lon, GOES fixed grid or RRFS Lambert. */
export interface GridIndexer {
    readonly rows: number;
    readonly cols: number;
    /** Nearest cell, or null outside the grid. */
    index(lat: number, lon: number): { row: number; col: number } | null;
    /** Cell centre as [lat, lon]. */
    center(row: number, col: number): [number, number];
    /** Inclusive row/col window covering a lat/lon box, clipped to the grid; null if they don't meet. */
    window(
        latMin: number,
        latMax: number,
        lonMin: number,
        lonMax: number,
    ): { r0: number; r1: number; c0: number; c1: number } | null;
}

export interface LatLonGridSpec {
    /** Centre of row 0, col 0. */
    readonly lat0: number;
    readonly lon0: number;
    /** Signed spacing; MRMS rows run south, so dLat < 0. */
    readonly dLat: number;
    readonly dLon: number;
    readonly rows: number;
    readonly cols: number;
}

/** A regular lat/lon grid, such as MRMS (0.01°). */
export function latLonGrid(spec: LatLonGridSpec): GridIndexer {
    const { lat0, lon0, dLat, dLon, rows, cols } = spec;
    const rowOf = (lat: number) => (lat - lat0) / dLat;
    const colOf = (lon: number) => (lon - lon0) / dLon;
    return {
        rows,
        cols,
        index(lat, lon) {
            const row = Math.round(rowOf(lat));
            const col = Math.round(colOf(lon));
            return row < 0 || col < 0 || row >= rows || col >= cols ? null : { row, col };
        },
        center: (row, col) => [lat0 + row * dLat, lon0 + col * dLon],
        window(latMin, latMax, lonMin, lonMax) {
            const ra = rowOf(latMin);
            const rb = rowOf(latMax);
            const ca = colOf(lonMin);
            const cb = colOf(lonMax);
            const r0 = Math.max(0, Math.floor(Math.min(ra, rb)));
            const r1 = Math.min(rows - 1, Math.ceil(Math.max(ra, rb)));
            const c0 = Math.max(0, Math.floor(Math.min(ca, cb)));
            const c1 = Math.min(cols - 1, Math.ceil(Math.max(ca, cb)));
            return r0 > r1 || c0 > c1 ? null : { r0, r1, c0, c1 };
        },
    };
}

/** One tile as Core serves it: a block of the global grid starting at (row0, col0). */
export interface FieldTile {
    readonly row0: number;
    readonly col0: number;
    readonly rows: number;
    readonly cols: number;
    readonly data: Uint16Array | Uint8Array;
}

/** A field as fetched: its grid, storage and tiles, stamped with the valid time of its oldest input frame. */
export interface FieldInput {
    readonly grid: GridIndexer;
    readonly encoding: FieldEncoding;
    readonly validTime: number;
    readonly tiles: readonly FieldTile[];
}

/** Read-only window on a shared grid. */
export interface FieldView {
    readonly name: string;
    readonly ageS: number; // oldest input frame
    readonly encoding: FieldEncoding;
    readonly grid: GridIndexer; // MRMS lat/lon, GOES fixed grid or RRFS Lambert
    get(row: number, col: number): number; // decoded, NaN if missing
    maxIn(poly: LocalPolygon): number; // skips NaN; NaN if all missing
    cellsIn(poly: LocalPolygon): Float32Array; // small decoded copy
}

/** 8-bit missing code. */
export const U8_MISSING = 255;

/** Calls `fn` for every cell of `view` whose centre lies in `poly`. */
export function scanCells(
    view: FieldView,
    poly: LocalPolygon,
    fn: (value: number, row: number, col: number, x: number, y: number) => void,
): void {
    const { frame } = poly;
    const corners = [
        frame.toLatLon(poly.minX, poly.minY),
        frame.toLatLon(poly.minX, poly.maxY),
        frame.toLatLon(poly.maxX, poly.minY),
        frame.toLatLon(poly.maxX, poly.maxY),
        frame.toLatLon((poly.minX + poly.maxX) / 2, poly.minY),
        frame.toLatLon((poly.minX + poly.maxX) / 2, poly.maxY),
    ];
    const lats = corners.map((c) => c[0]);
    const lons = corners.map((c) => c[1]);
    const win = view.grid.window(Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons));
    if (!win) return;
    for (let r = win.r0; r <= win.r1; r++)
        for (let c = win.c0; c <= win.c1; c++) {
            const [lat, lon] = view.grid.center(r, c);
            const [x, y] = frame.toXY(lat, lon);
            if (pointInPolygon(poly, x, y, true)) fn(view.get(r, c), r, c, x, y);
        }
}

function maxOf(values: Iterable<number>): number {
    let best = NaN;
    for (const v of values) if (!Number.isNaN(v) && !(v <= best)) best = v;
    return best;
}

abstract class BaseView implements FieldView {
    abstract readonly name: string;
    abstract readonly ageS: number;
    abstract readonly encoding: FieldEncoding;
    abstract readonly grid: GridIndexer;
    abstract get(row: number, col: number): number;
    maxIn(poly: LocalPolygon): number {
        return maxOf(this.cellsIn(poly));
    }
    cellsIn(poly: LocalPolygon): Float32Array {
        const out: number[] = [];
        scanCells(this, poly, (v) => out.push(v));
        return Float32Array.from(out);
    }
}

class TiledFieldView extends BaseView {
    readonly name: string;
    readonly ageS: number;
    readonly encoding: FieldEncoding;
    readonly grid: GridIndexer;
    private readonly tiles: readonly FieldTile[];

    constructor(name: string, input: FieldInput, cycleTime: number) {
        super();
        this.name = name;
        this.ageS = Math.max(0, (cycleTime - input.validTime) / 1000);
        this.encoding = input.encoding;
        this.grid = input.grid;
        this.tiles = input.tiles;
        for (const t of input.tiles)
            if (t.data.length !== t.rows * t.cols)
                throw new Error(`field ${name}: tile size ${t.data.length} != ${t.rows}×${t.cols}`);
    }

    get(row: number, col: number): number {
        for (const t of this.tiles) {
            const r = row - t.row0;
            const c = col - t.col0;
            if (r < 0 || c < 0 || r >= t.rows || c >= t.cols) continue;
            const raw = t.data[r * t.cols + c];
            if (this.encoding.kind === 'f16') return F16_TABLE[raw];
            return raw === U8_MISSING ? NaN : raw;
        }
        return NaN;
    }
}

const EMPTY_GRID: GridIndexer = {
    rows: 0,
    cols: 0,
    index: () => null,
    center: () => [NaN, NaN],
    window: () => null,
};

/** A field that was not delivered: every cell missing, infinitely old. */
class AbsentFieldView extends BaseView {
    readonly ageS = Infinity;
    readonly grid = EMPTY_GRID;
    readonly name: string;
    readonly encoding: FieldEncoding;
    constructor(name: string, encoding: FieldEncoding) {
        super();
        this.name = name;
        this.encoding = encoding;
    }
    get(): number {
        return NaN;
    }
}

/** The cells of a base view restricted to a fixed list (a site's buffer or channel cells). */
class CellSubsetView extends BaseView {
    readonly name: string;
    readonly ageS: number;
    readonly encoding: FieldEncoding;
    readonly grid: GridIndexer;
    private readonly base: FieldView;
    private readonly cells: readonly { row: number; col: number }[];
    constructor(base: FieldView, cells: readonly { row: number; col: number }[]) {
        super();
        this.base = base;
        this.cells = cells;
        this.name = base.name;
        this.ageS = base.ageS;
        this.encoding = base.encoding;
        this.grid = base.grid;
    }
    get(row: number, col: number): number {
        return this.base.get(row, col);
    }
    override cellsIn(poly: LocalPolygon): Float32Array {
        const out: number[] = [];
        for (const { row, col } of this.cells) {
            const [lat, lon] = this.grid.center(row, col);
            const [x, y] = poly.frame.toXY(lat, lon);
            if (pointInPolygon(poly, x, y, true)) out.push(this.base.get(row, col));
        }
        return Float32Array.from(out);
    }
}

export function fieldView(name: string, input: FieldInput, cycleTime: number): FieldView {
    return new TiledFieldView(name, input, cycleTime);
}

export function absentField(name: string, encoding: FieldEncoding): FieldView {
    return new AbsentFieldView(name, encoding);
}

export function subsetView(base: FieldView, cells: readonly { row: number; col: number }[]): FieldView {
    return new CellSubsetView(base, cells);
}
