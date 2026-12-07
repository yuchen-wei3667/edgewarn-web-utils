/**
 * A GRIB2 message as ECCC GeoMet's WCS writes one: section 1 with the run, template 3.0 rows south to north on the
 * WGS 84 ellipsoid (shape 5), IEEE packing (5.4, `precision` 1 = 32-bit, 2 = 64-bit). `bitmap` (one flag per point) adds
 * section 6, and the missing points are then left out of section 7. Shared by the decoder and the GeoMet source tests.
 */
export function geometGrib({ nx, ny, lat1, lon1, dlat, dlon, refMs, values, bitmap = null, precision = 1 }) {
    const u16 = (n) => [(n >>> 8) & 255, n & 255];
    const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const s32 = (n) => u32(n < 0 ? (0x80000000 | -n) >>> 0 : n);
    const section = (num, body) => [...u32(body.length + 5), num, ...body];
    const micro = (deg) => Math.round(deg * 1e6);
    const ref = new Date(refMs);
    const s1 = section(1, [...u16(54), ...u16(0), 2, 1, 1, ...u16(ref.getUTCFullYear()), ref.getUTCMonth() + 1, ref.getUTCDate(), ref.getUTCHours(), 0, 0, 0, 1]);
    const lon2 = (((lon1 + (nx - 1) * dlon) % 360) + 360) % 360;
    const s3 = section(3, [0, ...u32(nx * ny), 0, 0, ...u16(0), 5, 0, ...u32(0), 0, ...u32(0), 0, ...u32(0),
        ...u32(nx), ...u32(ny), ...u32(0), ...u32(0xffffffff), ...s32(micro(lat1)), ...u32(micro((lon1 + 360) % 360)), 48,
        ...s32(micro(lat1 + (ny - 1) * dlat)), ...u32(micro(lon2)), ...u32(micro(dlon)), ...u32(micro(dlat)), 0x40]);
    const s4 = section(4, [...u16(0), ...u16(0), 0, 0, 2, 0, 0, ...u16(0), 0, 1, ...u32(0), 1, 0, ...u32(0), 255, 0, ...u32(0)]);
    const kept = values.filter((_, i) => !bitmap || bitmap[i]);
    const s5 = section(5, [...u32(kept.length), ...u16(4), precision]);
    const flags = bitmap
        ? Array.from({ length: Math.ceil(values.length / 8) }, (_, b) => bitmap.slice(b * 8, b * 8 + 8).reduce((acc, f, k) => acc | (f ? 0x80 >> k : 0), 0))
        : [];
    const s6 = section(6, bitmap ? [0, ...flags] : [255]);
    const size = precision === 2 ? 8 : 4;
    const data = new Uint8Array(kept.length * size);
    const view = new DataView(data.buffer);
    kept.forEach((v, i) => (size === 8 ? view.setFloat64(i * 8, v) : view.setFloat32(i * 4, v)));
    const body = [...s1, ...s3, ...s4, ...s5, ...s6, ...section(7, [...data])];
    const total = 16 + body.length + 4;
    return new Uint8Array([0x47, 0x52, 0x49, 0x42, 0, 0, 0, 2, ...u32(0), ...u32(total), ...body, 0x37, 0x37, 0x37, 0x37]);
}
