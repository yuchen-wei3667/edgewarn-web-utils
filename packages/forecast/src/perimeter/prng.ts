/**
 * Seeded randomness for motion realizations, never Math.random: every browser and a replay draw the same paths.
 * Seed = FNV-1a 32 of "lineageRoot|cycle ISO", expanded through splitmix32 into xoshiro128** state.
 */

export function fnv1a32(text: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

function splitmix32(seed: number): () => number {
    let a = seed | 0;
    return () => {
        a = (a + 0x9e3779b9) | 0;
        let t = a ^ (a >>> 16);
        t = Math.imul(t, 0x21f0aaad);
        t ^= t >>> 15;
        t = Math.imul(t, 0x735a2d97);
        return (t ^ (t >>> 15)) >>> 0;
    };
}

const rotl = (x: number, k: number) => (x << k) | (x >>> (32 - k));

/** xoshiro128**, returning uniform floats in [0, 1). */
export function xoshiro128ss(seed: number): () => number {
    const mix = splitmix32(seed);
    let s0 = mix();
    let s1 = mix();
    let s2 = mix();
    let s3 = mix();
    if ((s0 | s1 | s2 | s3) === 0) s0 = 1;
    return () => {
        const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
        const t = s1 << 9;
        s2 ^= s0;
        s3 ^= s1;
        s1 ^= s2;
        s0 ^= s3;
        s2 ^= t;
        s3 = rotl(s3, 11);
        return result / 4294967296;
    };
}

/** Standard normal draws (Box–Muller) from a uniform source. */
export function gaussian(uniform: () => number): () => number {
    let spare: number | null = null;
    return () => {
        if (spare !== null) {
            const value = spare;
            spare = null;
            return value;
        }
        const u = 1 - uniform(); // (0, 1]
        const v = uniform();
        const radius = Math.sqrt(-2 * Math.log(u));
        spare = radius * Math.sin(2 * Math.PI * v);
        return radius * Math.cos(2 * Math.PI * v);
    };
}
