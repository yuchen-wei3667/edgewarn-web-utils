import { msToTimestamp, timestampToMs } from '@edgewarn/web-utils/time';

/**
 * Precipitation-type reflectivity: QC composite reflectivity coloured by the MRMS surface
 * precipitation flag. It has no S3 directory of its own; a consumer decodes both inputs for the
 * same tiles and fuses them (`fusePrecipTypeTile`), so the map draws it as one ordinary product.
 *
 * PrecipFlag has no sleet or freezing-rain class, so only rain and snow are drawn.
 */
export const PRECIP_TYPE_PRODUCT = 'PrecipTypeReflectivity';
export const PRECIP_TYPE_INPUTS = {
    reflectivity: 'MergedReflectivityQCComposite_00.50',
    flag: 'PrecipFlag_00.00',
} as const;

/**
 * Each type owns one SPAN-wide run of fused values: value = type * SPAN + dBZ, the 0-85 dBZ of the
 * reflectivity scale. Echoes at or below 0 dBZ are not drawn (as on composite reflectivity); stronger
 * than the top stay just under it.
 */
export const PRECIP_TYPE_SPAN = 85;
/** Index order matches the colormap's segments. */
export const PRECIP_TYPES = ['Rain', 'Snow'] as const;
const SNOW = 1;
/** PrecipFlag code for snow; every other code, and a missing flag, is drawn as rain. */
const FLAG_SNOW = 3;
/** Fused tiles hold tenths: value = R + X * 2^E over 10^D, like any GRIB2 field. */
export const PRECIP_TYPE_PACKING = { R: 0, E: 0, D: 1 } as const;
const TENTHS = 10;

/** PrecipFlag is written every two minutes on the minute. */
const FLAG_STEP_MS = 2 * 60_000;

/** S3 directory a product is listed and read from: the derived product follows its reflectivity. */
export const mrmsSourceDir = (id: string): string =>
    id === PRECIP_TYPE_PRODUCT ? PRECIP_TYPE_INPUTS.reflectivity : id;

/** Every S3 directory a product needs. */
export const mrmsInputDirs = (id: string): string[] =>
    id === PRECIP_TYPE_PRODUCT ? Object.values(PRECIP_TYPE_INPUTS) : [id];

/**
 * PrecipFlag timestamps to try for a reflectivity scan, best first: the two-minute slot holding the
 * scan, then the slot before it, because the newest flag file can land after the newest scan.
 */
export function precipFlagStamps(timestamp: string): string[] {
    const ms = timestampToMs(timestamp);
    if (ms === null) return [];
    const slot = Math.floor(ms / FLAG_STEP_MS) * FLAG_STEP_MS;
    return [msToTimestamp(slot), msToTimestamp(slot - FLAG_STEP_MS)];
}

/**
 * Type name and dBZ of a fused value, for cursor readouts. `types` names the runs in order, for a
 * consumer whose runs are not PrecipFlag's (a model's frozen run holds sleet and freezing rain too).
 */
export function describePrecipTypeValue(
    value: number,
    types: readonly string[] = PRECIP_TYPES,
): { type: string; dbz: number } | null {
    if (!Number.isFinite(value) || value < 0) return null;
    const index = Math.min(types.length - 1, Math.floor(value / PRECIP_TYPE_SPAN));
    const dbz = value - index * PRECIP_TYPE_SPAN;
    return { type: types[index], dbz: Math.round(dbz * TENTHS) / TENTHS };
}

/**
 * Fused value of one texel of the given type (an index into the runs): NaN at or below 0, which is
 * not drawn; above the top of the run it stays just under it. The intensity is dBZ here; a model
 * field packs its precipitation rate (mm/h) the same way.
 */
export function precipTypeValue(intensity: number, type: number): number {
    if (!(intensity > 0)) return NaN;
    return type * PRECIP_TYPE_SPAN + Math.min(intensity, PRECIP_TYPE_SPAN - 1 / TENTHS);
}

/** GRIB2-style packing of a tile's codes: value = R + (code - 2 + base) * 2^E over 10^D. */
export interface PrecipTypePacking {
    R: number;
    E: number;
    D: number;
}

/** A packed tile, `key` being whatever the caller names tiles by: codes 0 (no coverage) and 1 (missing) carry no value. */
export interface PrecipTypeTile<K = unknown> {
    key: K;
    width: number;
    height: number;
    codeBits: 8 | 16 | 32;
    base: number;
    data: ArrayBuffer;
}

const codesOf = (tile: PrecipTypeTile) =>
    tile.codeBits === 8
        ? new Uint8Array(tile.data)
        : tile.codeBits === 16
          ? new Uint16Array(tile.data)
          : new Uint32Array(tile.data);

/** Physical value of a tile code, or NaN for the no-coverage and missing codes (0 and 1). */
function physical(code: number, base: number, g: PrecipTypePacking): number {
    return code < 2 ? NaN : (g.R + (code - 2 + base) * 2 ** g.E) / 10 ** g.D;
}

/**
 * Fuse a reflectivity tile with the PrecipFlag tile of the same key into one 16-bit tile packed as
 * `PRECIP_TYPE_PACKING` (base 0). Both tiles come from the same 0.01° grid, so texels line up,
 * halo included. A missing flag tile draws everything as rain.
 */
export function fusePrecipTypeTile<K>(
    refl: PrecipTypeTile<K>,
    reflGrid: PrecipTypePacking,
    flag: PrecipTypeTile<K> | undefined,
    flagGrid: PrecipTypePacking | null,
): PrecipTypeTile<K> {
    const dbzCodes = codesOf(refl);
    const flagCodes =
        flag && flagGrid && flag.width === refl.width && flag.height === refl.height ? codesOf(flag) : null;
    const out = new Uint16Array(refl.width * refl.height);
    for (let k = 0; k < out.length; k++) {
        const snow = flagCodes !== null && physical(flagCodes[k], flag!.base, flagGrid!) === FLAG_SNOW;
        const value = precipTypeValue(physical(dbzCodes[k], refl.base, reflGrid), snow ? SNOW : 0);
        if (Number.isNaN(value)) continue; // code 0: nothing drawn
        out[k] = Math.round(value * TENTHS) + 2;
    }
    return { key: refl.key, width: refl.width, height: refl.height, codeBits: 16, base: 0, data: out.buffer };
}
