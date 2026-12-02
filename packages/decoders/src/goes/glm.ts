import { Hdf5File, Hdf5FormatError } from './hdf5.ts';
import type { AttrValue } from './hdf5.ts';
import type { ByteSource } from './source.ts';

/**
 * GOES-R Geostationary Lightning Mapper Level 2 lightning cluster-filter (GLM-L2-LCFA) files: one NetCDF-4
 * file per 20 seconds per satellite listing the flashes, groups and events GLM saw. {@link readGlmFlashes}
 * reads the flashes (a flash is a cluster of groups close in space and time, the unit lightning maps count)
 * with their position, first and last optical event, radiant energy, footprint and quality flag.
 */

export interface GlmFlash {
    /** Flash id within the file. */
    id: number;
    lat: number;
    lon: number;
    /** Time of the flash's first optical event, epoch ms. */
    timeMs: number;
    /** Time from its first to its last event, ms. */
    durationMs: number;
    /** Radiant energy at the sensor, joules (of order 1e-15 to 1e-12); null when the file marks it missing. */
    energyJ: number | null;
    /** Footprint, m²; null when missing. */
    areaM2: number | null;
    /** 0 for a good flash; other values flag degraded ones (see the GLM product user guide). */
    quality: number;
}

export interface GlmFile {
    /** `G16`, `G17`, `G18` or `G19`. */
    satellite: string;
    /** Start and end of the file's 20-second window, epoch ms. */
    startMs: number;
    endMs: number;
    flashes: GlmFlash[];
}

interface Variable {
    values: Float64Array;
    attrs: Map<string, AttrValue>;
}

const first = (v: AttrValue | undefined): number | undefined => (Array.isArray(v) ? v[0] : undefined);

/** Apply `_Unsigned`, `_FillValue`, `scale_factor` and `add_offset`; a fill value becomes NaN. */
function physical(v: Variable, bits: number): Float64Array {
    const unsigned = v.attrs.get('_Unsigned') === 'true';
    const fill = first(v.attrs.get('_FillValue'));
    const scale = first(v.attrs.get('scale_factor')) ?? 1;
    const offset = first(v.attrs.get('add_offset')) ?? 0;
    const wrap = 2 ** bits;
    const out = new Float64Array(v.values.length);
    for (let i = 0; i < out.length; i++) {
        let raw = v.values[i];
        const isFill =
            fill !== undefined && (raw === fill || (unsigned && raw < 0 && raw + wrap === fill + wrap));
        if (unsigned && raw < 0) raw += wrap;
        out[i] = isFill ? Number.NaN : raw * scale + offset;
    }
    return out;
}

/** Epoch ms of the reference time in a CF `seconds since YYYY-MM-DD HH:MM:SS[.sss]` unit. */
export function cfSecondsEpoch(units: string): number {
    const m = /^seconds since (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(units.trim());
    if (!m) throw new Hdf5FormatError(`Not a "seconds since" time unit: ${units}`);
    return Date.parse(`${m[1]}T${m[2]}Z`);
}

/** Read the flashes of a GLM-L2-LCFA file. A file with no flashes answers an empty list. */
export async function readGlmFlashes(source: ByteSource, signal?: AbortSignal): Promise<GlmFile> {
    const file = await Hdf5File.open(source, signal);
    const links = await file.links();
    const root = await file.attributes(await file.messages(file.rootAddress));
    const satellite = root.get('platform_ID');
    const start = Date.parse(String(root.get('time_coverage_start') ?? ''));
    const end = Date.parse(String(root.get('time_coverage_end') ?? ''));
    if (typeof satellite !== 'string' || !Number.isFinite(start) || !Number.isFinite(end))
        throw new Hdf5FormatError('The file is not a GLM-L2-LCFA file');

    const read = async (name: string): Promise<Variable & { bits: number }> => {
        const address = links.get(name);
        if (address === undefined) throw new Hdf5FormatError(`The file has no ${name} variable`);
        const msgs = await file.messages(address);
        const ds = await file.dataset(address);
        return {
            values: await file.numbers(ds, signal),
            attrs: await file.attributes(msgs),
            bits: ds.type.size * 8,
        };
    };
    const [id, lat, lon, firstEvent, lastEvent, energy, area, quality] = await Promise.all(
        [
            'flash_id',
            'flash_lat',
            'flash_lon',
            'flash_time_offset_of_first_event',
            'flash_time_offset_of_last_event',
            'flash_energy',
            'flash_area',
            'flash_quality_flag',
        ].map(read),
    );
    const timeBase = cfSecondsEpoch(String(firstEvent.attrs.get('units') ?? ''));
    const ids = physical(id, id.bits);
    const t0 = physical(firstEvent, firstEvent.bits);
    const t1 = physical(lastEvent, lastEvent.bits);
    const joules = physical(energy, energy.bits);
    const m2 = physical(area, area.bits);
    const flags = physical(quality, quality.bits);
    const flashes: GlmFlash[] = [];
    for (let i = 0; i < lat.values.length; i++) {
        flashes.push({
            id: ids[i],
            lat: lat.values[i],
            lon: lon.values[i],
            timeMs: Math.round(timeBase + t0[i] * 1000),
            durationMs: Math.max(0, Math.round((t1[i] - t0[i]) * 1000)),
            energyJ: Number.isNaN(joules[i]) ? null : joules[i],
            areaM2: Number.isNaN(m2[i]) ? null : m2[i],
            quality: Number.isNaN(flags[i]) ? -1 : flags[i],
        });
    }
    return { satellite, startMs: start, endMs: end, flashes };
}

/**
 * Flash counts on a regular latitude-longitude grid: `rows` × `cols` cells from `south`/`west` in steps of
 * `stepDeg`, row 0 the southernmost. Flashes outside the grid are left out. For a flash density map.
 */
export function glmFlashCounts(
    flashes: readonly Pick<GlmFlash, 'lat' | 'lon'>[],
    grid: { west: number; south: number; stepDeg: number; cols: number; rows: number },
): Uint32Array {
    const out = new Uint32Array(grid.cols * grid.rows);
    for (const f of flashes) {
        const c = Math.floor((f.lon - grid.west) / grid.stepDeg);
        const r = Math.floor((f.lat - grid.south) / grid.stepDeg);
        if (c >= 0 && c < grid.cols && r >= 0 && r < grid.rows) out[r * grid.cols + c]++;
    }
    return out;
}
