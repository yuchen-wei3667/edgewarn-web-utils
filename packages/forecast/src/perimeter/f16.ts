/**
 * IEEE half floats as Core writes them from numpy. The browser reads the bits into a Uint16Array and decodes
 * through one 65,536-entry table, so nothing depends on Float16Array or Math.f16round being available.
 */

/** Bits of the missing value (a quiet NaN). */
export const F16_MISSING = 0x7e00;

function decodeBits(h: number): number {
    const sign = h & 0x8000 ? -1 : 1;
    const exponent = (h >> 10) & 0x1f;
    const mantissa = h & 0x3ff;
    if (exponent === 0) return sign * mantissa * 2 ** -24;
    if (exponent === 31) return mantissa ? NaN : sign * Infinity;
    return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

/** bits -> value, NaN = missing. 256 kB, built once. */
export const F16_TABLE: Float32Array = (() => {
    const table = new Float32Array(65536);
    for (let h = 0; h < 65536; h++) table[h] = decodeBits(h);
    return table;
})();

/** Largest |x| that still rounds to a finite half (halfway to 65536 rounds to even, which overflows). */
const F16_OVERFLOW = 65520;

/** Rounds to the nearest float16 value, ties to even, as numpy converts a float64. */
export function f16round(x: number): number {
    if (!Number.isFinite(x) || x === 0) return x;
    const a = Math.abs(x);
    if (a >= F16_OVERFLOW) return Math.sign(x) * Infinity;
    let e = Math.floor(Math.log2(a));
    if (2 ** e > a) e--;
    else if (2 ** (e + 1) <= a) e++;
    const step = 2 ** (Math.max(e, -14) - 10);
    const q = a / step; // exact: step is a power of two
    let r = Math.floor(q);
    const frac = q - r;
    if (frac > 0.5 || (frac === 0.5 && r % 2 === 1)) r++;
    return Math.sign(x) * r * step;
}

/** The half-float bits of `x` after f16round; NaN gives F16_MISSING. */
export function f16bits(x: number): number {
    if (Number.isNaN(x)) return F16_MISSING;
    const r = f16round(x);
    const sign = r < 0 || Object.is(r, -0) ? 0x8000 : 0;
    const a = Math.abs(r);
    if (a === Infinity) return sign | 0x7c00;
    if (a === 0) return sign;
    let e = Math.floor(Math.log2(a));
    if (2 ** e > a) e--;
    else if (2 ** (e + 1) <= a) e++;
    if (e < -14) return sign | Math.round(a / 2 ** -24);
    return sign | ((e + 15) << 10) | Math.round((a / 2 ** e - 1) * 1024);
}
