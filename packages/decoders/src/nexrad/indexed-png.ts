/**
 * Palette and grayscale PNGs read as raw pixel values rather than colours, for images whose index is the
 * value (the IEM NEXRAD mosaics). Non-interlaced, colour type 3 (palette, 1 to 8 bits) or 0 (gray, 8 bits).
 * Inflates with the platform's `DecompressionStream`.
 */

export interface IndexedPng {
    width: number;
    height: number;
    /** One value per pixel, row 0 the top. */
    indices: Uint8Array;
    /** Palette as RGB triples, empty for a grayscale image. */
    palette: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Largest image read: 80 million pixels (the n0q mosaic is 66 million). */
const MAX_PIXELS = 80_000_000;

async function inflateZlib(data: Uint8Array): Promise<Uint8Array> {
    const stream = new Blob([data as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

function paeth(a: number, b: number, c: number): number {
    const pa = Math.abs(b - c);
    const pb = Math.abs(a - c);
    const pc = Math.abs(a + b - 2 * c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Read the pixel values of a palette or 8-bit grayscale PNG. */
export async function decodeIndexedPng(bytes: Uint8Array): Promise<IndexedPng> {
    if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('Not a PNG file');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let width = 0;
    let height = 0;
    let depth = 0;
    let colorType = -1;
    let palette = new Uint8Array(0);
    const idat: Uint8Array[] = [];
    let at = 8;
    for (;;) {
        if (at + 12 > bytes.length) throw new Error('Truncated PNG file');
        const length = view.getUint32(at);
        const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
        const data = bytes.subarray(at + 8, at + 8 + length);
        if (data.length !== length) throw new Error('Truncated PNG file');
        at += 12 + length;
        if (type === 'IHDR') {
            width = view.getUint32(data.byteOffset - bytes.byteOffset);
            height = view.getUint32(data.byteOffset - bytes.byteOffset + 4);
            depth = data[8];
            colorType = data[9];
            if (data[10] !== 0 || data[11] !== 0) throw new Error('Unsupported PNG compression or filter');
            if (data[12] !== 0) throw new Error('Interlaced PNGs are not supported');
        } else if (type === 'PLTE') palette = data.slice();
        else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND') break;
    }
    const supported = (colorType === 3 && [1, 2, 4, 8].includes(depth)) || (colorType === 0 && depth === 8);
    if (!supported) throw new Error(`Unsupported PNG: colour type ${colorType}, ${depth} bits`);
    if (!width || !height || width * height > MAX_PIXELS) throw new Error('PNG image too large or empty');

    const joined = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
    let o = 0;
    for (const d of idat) {
        joined.set(d, o);
        o += d.length;
    }
    const raw = await inflateZlib(joined);
    const stride = Math.ceil((width * depth) / 8);
    if (raw.length < (stride + 1) * height) throw new Error('PNG image data is short');

    const indices = new Uint8Array(width * height);
    let prev = new Uint8Array(stride);
    let row = new Uint8Array(stride);
    const perByte = 8 / depth;
    const mask = (1 << depth) - 1;
    for (let y = 0; y < height; y++) {
        const p = y * (stride + 1);
        const filter = raw[p];
        row.set(raw.subarray(p + 1, p + 1 + stride));
        for (let i = 0; i < stride; i++) {
            const a = i > 0 ? row[i - 1] : 0;
            const b = prev[i];
            const c = i > 0 ? prev[i - 1] : 0;
            if (filter === 1) row[i] = row[i] + a;
            else if (filter === 2) row[i] = row[i] + b;
            else if (filter === 3) row[i] = row[i] + ((a + b) >> 1);
            else if (filter === 4) row[i] = row[i] + paeth(a, b, c);
            else if (filter !== 0) throw new Error(`Bad PNG filter type ${filter}`);
        }
        const out = y * width;
        if (depth === 8) indices.set(row.subarray(0, width), out);
        else
            for (let x = 0; x < width; x++) {
                const byte = row[Math.floor(x / perByte)];
                indices[out + x] = (byte >> (8 - depth * ((x % perByte) + 1))) & mask;
            }
        [prev, row] = [row, prev];
    }
    return { width, height, indices, palette };
}
