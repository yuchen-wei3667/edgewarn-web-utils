import { dayToMs } from './data-sources.ts';
import type { DataSourceEntry } from './data-sources.ts';

/**
 * A search index over everything a host can show: data sources, model datasets, fields, products. Items
 * are matched by words (with prefixes and common weather synonyms), by variable, by whether they cover a
 * place or box, and by whether their archive holds a time. No requests; build the index once from the
 * registry entries and model datasets and search it as the user types.
 */

export interface CatalogBox {
    west: number;
    south: number;
    east: number;
    north: number;
}

export interface CatalogItem<T = unknown> {
    id: string;
    label: string;
    /** `radar`, `satellite`, `mrms`, `obs`, `model`, `products`, `climate`... */
    kind: string;
    /** Variables or fields it offers (`Reflectivity`, `2 m Temperature`). */
    variables?: readonly string[];
    /** Other words that should find it: provider, aliases, product codes. */
    keywords?: readonly string[];
    /** Areas it covers; absent or null for global or unknown coverage. */
    coverage?: readonly CatalogBox[] | null;
    /** First and last UTC days with data, `YYYY-MM-DD`; null for open-ended or unknown. */
    start?: string | null;
    end?: string | null;
    /** False for a live-only item with no past data. Default true. */
    history?: boolean;
    /** Anything the host wants back with a hit (the registry entry, a dataset id). */
    data?: T;
}

export interface CatalogQuery {
    /** Free text; every word must match the item's label, variables or keywords (prefixes count). */
    text?: string;
    kinds?: readonly string[];
    /** Items offering a variable matching this text. */
    variable?: string;
    /** Items covering a point. */
    at?: { lat: number; lon: number };
    /** Items covering any part of a box. */
    within?: CatalogBox;
    /** Items whose archive may hold this time (epoch ms). Live-only items match only times in the past day. */
    timeMs?: number;
    /** Now, for the live-only rule. Default `Date.now()`. */
    nowMs?: number;
    /** Most results. Default all. */
    limit?: number;
}

export interface CatalogHit<T = unknown> {
    item: CatalogItem<T>;
    score: number;
    /** Variables that matched the text or the variable filter. */
    matchedVariables: string[];
}

/** Words that stand for each other in a search: a query word finds items using any word of its group. */
const SYNONYMS: readonly (readonly string[])[] = [
    ['reflectivity', 'refl', 'dbz', 'radar'],
    ['temperature', 'temp', 't2m'],
    ['dewpoint', 'dew', 'td'],
    ['precipitation', 'precip', 'qpe', 'qpf', 'rain', 'rainfall'],
    ['snow', 'snowfall'],
    ['wind', 'winds', 'gust', 'gusts'],
    ['pressure', 'mslp', 'slp'],
    ['satellite', 'goes', 'abi', 'imagery'],
    ['visibility', 'vis'],
    ['cloud', 'clouds', 'cloudcover'],
    ['height', 'heights', 'geopotential', 'hgt'],
    ['humidity', 'rh', 'moisture'],
    ['helicity', 'srh'],
    ['observations', 'obs', 'metar', 'asos'],
    ['warning', 'warnings', 'polygons', 'sbw'],
    ['climate', 'normals', 'climatology'],
    ['ensemble', 'members', 'ens'],
];

const SYN_OF = new Map<string, readonly string[]>();
for (const group of SYNONYMS) for (const w of group) SYN_OF.set(w, group);

/** Lower-case words of letters and digits; `2 m` and `500mb` stay as written. */
export function catalogTokens(text: string): string[] {
    return (
        text
            .toLowerCase()
            .normalize('NFKD')
            .replace(/[̀-ͯ]/g, '')
            .match(/[a-z0-9]+/g) ?? []
    );
}

const WEIGHT = { label: 3, id: 3, variable: 2, keyword: 1 } as const;

export interface CatalogIndex<T = unknown> {
    items: readonly CatalogItem<T>[];
    /** Word to the items holding it, with the best weight per item. */
    words: Map<string, Map<number, number>>;
    /** Each item's variables as tokens, for the variable filter and reporting. */
    variableTokens: readonly (readonly string[][])[];
}

/** Builds the index. Items keep their order for ties. */
export function buildCatalogIndex<T>(items: readonly CatalogItem<T>[]): CatalogIndex<T> {
    const words = new Map<string, Map<number, number>>();
    const add = (word: string, item: number, weight: number) => {
        let m = words.get(word);
        if (!m) words.set(word, (m = new Map()));
        m.set(item, Math.max(m.get(item) ?? 0, weight));
    };
    const variableTokens = items.map((it, k) => {
        for (const w of catalogTokens(it.label)) add(w, k, WEIGHT.label);
        for (const w of catalogTokens(it.id)) add(w, k, WEIGHT.id);
        add(it.kind.toLowerCase(), k, WEIGHT.keyword);
        for (const kw of it.keywords ?? []) for (const w of catalogTokens(kw)) add(w, k, WEIGHT.keyword);
        return (it.variables ?? []).map((v) => {
            const t = catalogTokens(v);
            for (const w of t) add(w, k, WEIGHT.variable);
            return t;
        });
    });
    return { items, words, variableTokens };
}

/** Every indexed word a query word can mean: itself, its synonyms, and words they begin (two letters or more). */
function expand(index: CatalogIndex<unknown>, word: string): string[] {
    const forms = new Set([word, ...(SYN_OF.get(word) ?? [])]);
    const out: string[] = [];
    for (const w of index.words.keys())
        for (const f of forms)
            if (w === f || (f.length >= 2 && w.startsWith(f))) {
                out.push(w);
                break;
            }
    return out;
}

/** Item -> best weight among the words a query word can mean, a whole-word match counting more than a prefix. */
function matches(index: CatalogIndex<unknown>, word: string): Map<number, number> {
    const forms = new Set([word, ...(SYN_OF.get(word) ?? [])]);
    const out = new Map<number, number>();
    for (const w of expand(index, word)) {
        const exact = forms.has(w) ? 1 : 0.6;
        for (const [item, weight] of index.words.get(w) ?? [])
            out.set(item, Math.max(out.get(item) ?? 0, weight * exact));
    }
    return out;
}

const boxesTouch = (a: CatalogBox, b: CatalogBox): boolean => {
    if (a.north < b.south || b.north < a.south) return false;
    const span = (x: CatalogBox): [number, number] => [x.west, x.east < x.west ? x.east + 360 : x.east];
    const [aw, ae] = span(a);
    const [bw, be] = span(b);
    return [-360, 0, 360].some((s) => aw + s <= be && bw <= ae + s);
};

function covers(item: CatalogItem<unknown>, box: CatalogBox): boolean {
    return !item.coverage || item.coverage.some((c) => boxesTouch(c, box));
}

function holdsTime(item: CatalogItem<unknown>, timeMs: number, nowMs: number): boolean {
    if (item.history === false) return timeMs >= nowMs - 86_400_000 && timeMs <= nowMs + 3_600_000;
    const start = item.start ? dayToMs(item.start) : Number.NaN;
    const end = item.end ? dayToMs(item.end) : Number.NaN;
    if (Number.isFinite(start) && timeMs < start) return false;
    if (Number.isFinite(end) && timeMs >= end + 86_400_000) return false;
    return true;
}

/** Items matching every part of the query, best first. */
export function searchCatalog<T>(index: CatalogIndex<T>, query: CatalogQuery): CatalogHit<T>[] {
    const words = catalogTokens(query.text ?? '');
    const variableWords = catalogTokens(query.variable ?? '');
    const nowMs = query.nowMs ?? Date.now();
    const perWord = words.map((w) => matches(index, w));
    const box =
        query.within ??
        (query.at
            ? { west: query.at.lon, east: query.at.lon, south: query.at.lat, north: query.at.lat }
            : undefined);
    const varMatches = (tokens: readonly string[], qs: readonly string[]) =>
        qs.length > 0 &&
        qs.every((q) => {
            const forms = [q, ...(SYN_OF.get(q) ?? [])];
            return tokens.some((t) => forms.some((f) => t === f || (f.length >= 2 && t.startsWith(f))));
        });
    const hits: { hit: CatalogHit<T>; order: number }[] = [];
    index.items.forEach((item, k) => {
        if (query.kinds && !query.kinds.includes(item.kind)) return;
        if (box && !covers(item, box)) return;
        if (query.timeMs !== undefined && !holdsTime(item, query.timeMs, nowMs)) return;
        let score = 0;
        for (const m of perWord) {
            const s = m.get(k);
            if (!s) return;
            score += s;
        }
        // A variable matches when each query word is one of its words, a synonym of one, or begins one.
        const vars = item.variables ?? [];
        const matchedVariables = vars.filter((_, v) =>
            variableWords.length
                ? varMatches(index.variableTokens[k][v], variableWords)
                : words.some((w) => varMatches(index.variableTokens[k][v], [w])),
        );
        if (variableWords.length) {
            if (matchedVariables.length === 0) return;
            score += WEIGHT.variable;
        }
        hits.push({ hit: { item, score, matchedVariables }, order: k });
    });
    hits.sort((a, b) => b.hit.score - a.hit.score || a.order - b.order);
    const out = hits.map((h) => h.hit);
    return query.limit !== undefined ? out.slice(0, Math.max(0, query.limit)) : out;
}

/** A registry entry as a catalog item; coverage and variables come from the host where it knows them. */
export function catalogItemFromSource(
    entry: DataSourceEntry,
    extra: Pick<CatalogItem<DataSourceEntry>, 'variables' | 'keywords' | 'coverage'> = {},
): CatalogItem<DataSourceEntry> {
    return {
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
        variables: extra.variables,
        keywords: [entry.provider, ...(extra.keywords ?? [])],
        coverage: extra.coverage ?? null,
        start: entry.archiveStart,
        end: entry.archiveEnd,
        history: entry.history,
        data: entry,
    };
}
