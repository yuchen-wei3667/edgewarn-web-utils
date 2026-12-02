import { dailyTimeListing } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import { listS3Pages } from '@edgewarn/web-utils/net';
import type { S3Object } from '@edgewarn/web-utils/net';
import { NEXRAD_LEVEL3_URL } from './config.ts';
import type { NexradListingOptions } from './listing.ts';

/**
 * Any Level III product of a WSR-88D or a TDWR in the Unidata bucket, one file per product and scan:
 * `SITE_PRODUCT_YYYY_MM_DD_HH_MM_SS`, the site without its first letter (`KTLX` is `TLX`, `TOKC` is `OKC`).
 * The volume listing in `listing.ts` reads the super-resolution radials; this reads any other product,
 * such as the VAD wind profile (`NVW`, decoded by `decodeVadWindProfile`) and the TDWR radials
 * (decoded by `decodeLevel3Radial`). Files of both start on 31 Mar 2020.
 */

/** TDWR Level III radial products, all read by `decodeLevel3Radial`. */
export const TDWR_LEVEL3_PRODUCTS = {
    /** Base reflectivity of the three lowest tilts (product 180), 48 nm in 150 m bins. */
    reflectivity: ['TZ0', 'TZ1', 'TZ2'],
    /** Base velocity of the three lowest tilts (product 182), 48 nm in 150 m bins. */
    velocity: ['TV0', 'TV1', 'TV2'],
    /** Long-range reflectivity (product 186), 225 nm in 300 m bins. */
    longRange: ['TZL'],
} as const;

/** The VAD wind profile product. */
export const VAD_WIND_PROFILE_PRODUCT = 'NVW';

export interface Level3ProductObject extends S3Object {
    /** Site as given, with its first letter (`KTLX`, `TOKC`). */
    site: string;
    product: string;
    /** Scan time from the key, epoch ms. */
    timeMs: number;
}

const KEY = /^([A-Z0-9]{3})_([A-Z0-9]{3})_(\d{4})_(\d{2})_(\d{2})_(\d{2})_(\d{2})_(\d{2})$/;
const SITE = /^[A-Z]{4}$/;
const PRODUCT = /^[A-Z0-9]{3}$/;

/** Parse any Level III key; null for anything else. The site comes back without its first letter. */
export function parseLevel3ProductKey(key: string): { site: string; product: string; timeMs: number } | null {
    const m = KEY.exec(key);
    if (!m) return null;
    const [, site, product, y, mo, d, h, mi, s] = m;
    const timeMs = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
    if (new Date(timeMs).getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59) return null;
    return { site, product, timeMs };
}

/** Every file of one product of one site on the UTC day holding `day`, oldest first. */
export async function listLevel3ProductDay(
    site: string,
    product: string,
    day: Date,
    opts: NexradListingOptions = {},
): Promise<Level3ProductObject[]> {
    if (!SITE.test(site)) throw new RangeError(`Not a radar site id: ${site}`);
    if (!PRODUCT.test(product)) throw new RangeError(`Not a Level III product: ${product}`);
    const short = site.slice(1);
    const iso = day.toISOString();
    const prefix = `${short}_${product}_${iso.slice(0, 4)}_${iso.slice(5, 7)}_${iso.slice(8, 10)}_`;
    const out: Level3ProductObject[] = [];
    await listS3Pages(
        opts.level3Url ?? NEXRAD_LEVEL3_URL,
        { prefix },
        { fetcher: opts.fetcher, signal: opts.signal, label: 'NEXRAD' },
        (page) => {
            for (const o of page.objects) {
                const parsed = parseLevel3ProductKey(o.key);
                if (parsed && parsed.site === short && parsed.product === product)
                    out.push({ ...o, site, product, timeMs: parsed.timeMs });
            }
        },
    );
    return out.sort((a, b) => a.timeMs - b.timeMs);
}

/** One product of one site as a time listing: frame ids are the keys. */
export function level3ProductTimeListing(
    site: string,
    product: string,
    opts: NexradListingOptions = {},
): TimeListing<Level3ProductObject> {
    return dailyTimeListing<Level3ProductObject>({
        source: `nexrad-l3:${site}:${product}`,
        listDay: (day, o) =>
            listLevel3ProductDay(site, product, day, { ...opts, signal: o.signal ?? opts.signal }),
        timeOf: (f) => f.timeMs,
        idOf: (f) => f.key,
    });
}
