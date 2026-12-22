/** Segment a sweep into internally unfolded regions, then merge them by choosing integer fold offsets. */
import type { SweepInput } from './sweep.ts';

/** Equal intervals of [−Vn, Vn] that split gates into regions. */
const SPLITS = 8;

export interface Regions {
    /** Region of each gate, or −1 for a missing gate. */
    label: Int32Array;
    count: number;
}

/** Connected gates (4 neighbours, azimuth wraps on a full sweep) in the same velocity interval form a region. */
export function segment(input: SweepInput): Regions {
    const { rows, gates, velocity, nyquist } = input;
    const n = rows * gates;
    const bin = new Int8Array(n).fill(-1);
    for (let r = 0; r < rows; r++) {
        const vn = nyquist[r];
        for (let g = 0; g < gates; g++) {
            const v = velocity[r * gates + g];
            if (Number.isNaN(v)) continue;
            bin[r * gates + g] = Math.min(
                SPLITS - 1,
                Math.max(0, Math.floor(((v + vn) / (2 * vn)) * SPLITS)),
            );
        }
    }
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (i: number) => {
        while (parent[i] !== i) i = parent[i] = parent[parent[i]];
        return i;
    };
    forEachNeighbourPair(input, bin, (i, j) => {
        if (bin[i] !== bin[j]) return;
        const a = find(i),
            b = find(j);
        if (a !== b) parent[a < b ? b : a] = a < b ? a : b;
    });
    const label = new Int32Array(n).fill(-1);
    let count = 0;
    for (let i = 0; i < n; i++) {
        if (bin[i] < 0) continue;
        // A root is the lowest gate of its region, so it is labelled before the rest.
        const root = find(i);
        label[i] = root === i ? count++ : label[root];
    }
    return { label, count };
}

/** Visit each pair of neighbouring gates that are both members (`member[i] >= 0`). */
function forEachNeighbourPair(
    { rows, gates, wrap }: SweepInput,
    member: Int8Array | Int32Array,
    visit: (i: number, j: number) => void,
) {
    for (let r = 0; r < rows; r++) {
        const next = r + 1 < rows ? r + 1 : wrap ? 0 : -1;
        const down = next >= 0 && next !== r ? (next - r) * gates : 0;
        for (let g = 0; g < gates; g++) {
            const i = r * gates + g;
            if (member[i] < 0) continue;
            if (g + 1 < gates && member[i + 1] >= 0) visit(i, i + 1);
            if (down && member[i + down] >= 0) visit(i, i + down);
        }
    }
}

/**
 * The boundaries between clusters of regions, in flat arrays. Boundary e separates clusters a[e] and b[e].
 *
 * Each gate edge across it votes for the fold k = round((v_a − v_b) / 2Vn), i.e. shifting b by k folds removes the
 * jump there. The vote weighs 1 where nothing else remains of the jump, down to 0 where the remainder is Vn and the
 * next fold would do as well. A vote, unlike a mean, is not dragged off by shear or noise.
 */
class Boundaries {
    count = 0;
    readonly a: Int32Array;
    readonly b: Int32Array;
    /** Sum of the votes for all folds. */
    readonly total: Float32Array;
    /** Linked list of votes per boundary: fold, weight, next vote. A new boundary holds folds −1, 0 and 1. */
    private readonly firstVote: Int32Array;
    private readonly voteFold: Int32Array;
    private readonly voteWeight: Float32Array;
    private readonly nextVote: Int32Array;
    /** Linked list of boundaries per cluster. Entry 2e is boundary e seen from a, 2e + 1 from b. */
    readonly first: Int32Array;
    readonly next: Int32Array;
    /** Open-addressing hash from a pair of clusters to boundary + 1. */
    private readonly table: Int32Array;
    private readonly shift: number;

    constructor(regions: number) {
        // Regions of a sweep form a planar graph, which has fewer than three boundaries per region.
        const most = 3 * regions;
        this.a = new Int32Array(most);
        this.b = new Int32Array(most);
        this.total = new Float32Array(most);
        this.firstVote = new Int32Array(most);
        this.voteFold = new Int32Array(3 * most);
        this.voteWeight = new Float32Array(3 * most);
        this.nextVote = new Int32Array(3 * most);
        this.first = new Int32Array(regions).fill(-1);
        this.next = new Int32Array(2 * most);
        const bits = Math.max(1, Math.ceil(Math.log2(2 * most + 1)));
        this.table = new Int32Array(2 ** bits);
        this.shift = 32 - bits;
    }

    /** Slot of the boundary between two clusters, or the empty slot where it belongs. */
    private slot(x: number, y: number): number {
        const { a, b, table } = this;
        for (let s = this.home(x, y); ; s = (s + 1) & (table.length - 1)) {
            const e = table[s] - 1;
            if (e < 0 || (a[e] === x && b[e] === y) || (a[e] === y && b[e] === x)) return s;
        }
    }

    private home(x: number, y: number): number {
        return Math.imul(Math.imul(Math.min(x, y), 0x9e3779b1) + Math.max(x, y), 0x85ebca6b) >>> this.shift;
    }

    private unlist(e: number) {
        const { a, b, table } = this,
            mask = table.length - 1;
        let hole = this.slot(a[e], b[e]);
        // Move later entries of the run back into the hole when their home slot allows it.
        for (let s = (hole + 1) & mask; table[s]; s = (s + 1) & mask) {
            const home = this.home(a[table[s] - 1], b[table[s] - 1]);
            if (((s - home) & mask) < ((s - hole) & mask)) continue;
            table[hole] = table[s];
            hole = s;
        }
        table[hole] = 0;
    }

    /** Add a gate edge between regions x and y whose velocities differ by `jump` folds. */
    vote(x: number, y: number, jump: number) {
        const s = this.slot(x, y);
        let e = this.table[s] - 1;
        if (e < 0) {
            e = this.count++;
            this.table[s] = e + 1;
            this.a[e] = x;
            this.b[e] = y;
            this.link(2 * e, x);
            this.link(2 * e + 1, y);
            this.firstVote[e] = 3 * e;
            for (let k = 0; k < 3; k++) {
                this.voteFold[3 * e + k] = k - 1;
                this.nextVote[3 * e + k] = k < 2 ? 3 * e + k + 1 : -1;
            }
        }
        const signed = this.a[e] === x ? jump : -jump,
            fold = Math.round(signed),
            weight = 1 - 2 * Math.abs(signed - fold);
        this.voteWeight[3 * e + fold + 1] += weight;
        this.total[e] += weight;
    }

    private link(entry: number, cluster: number) {
        this.next[entry] = this.first[cluster];
        this.first[cluster] = entry;
    }

    /** The vote for the winning fold; of equals, the smallest fold. */
    winner(e: number): number {
        const { voteFold, voteWeight, nextVote } = this;
        let best = this.firstVote[e];
        for (let p = nextVote[best]; p >= 0; p = nextVote[p])
            if (
                voteWeight[p] > voteWeight[best] ||
                (voteWeight[p] === voteWeight[best] && Math.abs(voteFold[p]) < Math.abs(voteFold[best]))
            )
                best = p;
        return best;
    }

    foldOf(vote: number): number {
        return this.voteFold[vote];
    }

    /** How decisive a boundary is: winning votes minus all others. */
    margin(e: number): number {
        return 2 * this.voteWeight[this.winner(e)] - this.total[e];
    }

    /**
     * Hand the boundaries of `from` to `to` after a shift of `from` by `shift` folds; a boundary that duplicates one
     * of `to` adds its votes to that one. Reports each boundary that is gone and each that changed.
     */
    transfer(
        from: number,
        to: number,
        shift: number,
        gone: (e: number) => void,
        changed: (e: number) => void,
    ) {
        const { a, b, voteFold, voteWeight, nextVote } = this;
        for (let entry = this.first[from], after; entry >= 0; entry = after) {
            after = this.next[entry];
            const e = entry >> 1,
                fromIsA = !(entry & 1);
            // Dropped earlier, through its other cluster.
            if (a[e] < 0) continue;
            const other = fromIsA ? b[e] : a[e];
            this.unlist(e);
            if (other === to) {
                a[e] = -1;
                gone(e);
                continue;
            }
            for (let p = this.firstVote[e]; p >= 0; p = nextVote[p]) voteFold[p] += fromIsA ? shift : -shift;
            const s = this.slot(to, other),
                same = this.table[s] - 1;
            if (same < 0) {
                if (fromIsA) a[e] = to;
                else b[e] = to;
                this.table[s] = e + 1;
                this.link(entry, to);
                changed(e);
                continue;
            }
            const sign = (a[same] === to) === fromIsA ? 1 : -1;
            for (let p = this.firstVote[e], following; p >= 0; p = following) {
                following = nextVote[p];
                if (!voteWeight[p]) continue;
                voteFold[p] *= sign;
                let q = this.firstVote[same];
                while (q >= 0 && voteFold[q] !== voteFold[p]) q = nextVote[q];
                if (q >= 0) voteWeight[q] += voteWeight[p];
                else {
                    nextVote[p] = this.firstVote[same];
                    this.firstVote[same] = p;
                }
            }
            this.total[same] += this.total[e];
            a[e] = -1;
            gone(e);
            changed(same);
        }
        this.first[from] = -1;
    }
}

export interface Merged {
    /** Fold of each region relative to the rest of its group. */
    fold: Int32Array;
    /** Group of each region; the id is one of the group's regions. */
    groupOf: Int32Array;
}

/**
 * Merge along the most decisive boundary first, shifting one side by the winning fold. Two clusters that touch along
 * few gate edges for their size (fewer than the side of a square of that many gates) are not merged when the fold
 * there would put their mean velocities more than half a fold apart: such a contact is often noise.
 */
export function merge(input: SweepInput, { label, count: regions }: Regions): Merged {
    const { gates, velocity, nyquist } = input;
    const boundaries = new Boundaries(regions);
    forEachNeighbourPair(input, label, (i, j) => {
        if (label[i] === label[j]) return;
        const span = nyquist[(i / gates) | 0] + nyquist[(j / gates) | 0];
        boundaries.vote(label[i], label[j], (velocity[i] - velocity[j]) / span);
    });

    // Gates and summed velocity, in folds, of each cluster of merged regions.
    const size = new Int32Array(regions),
        sum = new Float64Array(regions);
    for (let i = 0; i < label.length; i++) {
        if (label[i] < 0) continue;
        size[label[i]]++;
        sum[label[i]] += velocity[i] / (2 * nyquist[(i / gates) | 0]);
    }

    // Each cluster is a tree of regions; `fold` is relative to the parent until the end.
    const groupOf = Int32Array.from({ length: regions }, (_, l) => l);
    const fold = new Int32Array(regions);
    const { a, b, total } = boundaries;
    const queue = new BoundaryQueue(boundaries.count);
    for (let e = 0; e < boundaries.count; e++) queue.set(e, boundaries.margin(e));
    const gone = (e: number) => queue.remove(e),
        changed = (e: number) => queue.set(e, boundaries.margin(e));
    for (let e = queue.pop(); e >= 0; e = queue.pop()) {
        const k = boundaries.foldOf(boundaries.winner(e));
        // The boundary stays, so it is tried again once further merges change it.
        if (
            total[e] ** 2 < Math.min(size[a[e]], size[b[e]]) &&
            Math.abs(sum[a[e]] / size[a[e]] - sum[b[e]] / size[b[e]] - k) > 0.5
        )
            continue;
        const aIsSmall = size[a[e]] < size[b[e]];
        const small = aIsSmall ? a[e] : b[e],
            large = aIsSmall ? b[e] : a[e],
            shift = aIsSmall ? -k : k;
        groupOf[small] = large;
        fold[small] = shift;
        sum[large] += sum[small] + shift * size[small];
        size[large] += size[small];
        boundaries.transfer(small, large, shift, gone, changed);
    }

    for (let l = 0; l < regions; l++) {
        let root = l,
            depthFold = 0;
        while (groupOf[root] !== root) {
            depthFold += fold[root];
            root = groupOf[root];
        }
        // Point the whole path at the root, so each step is climbed once.
        for (let p = l; p !== root;) {
            const up = groupOf[p],
                own = fold[p];
            groupOf[p] = root;
            fold[p] = depthFold;
            depthFold -= own;
            p = up;
        }
    }
    return { fold, groupOf };
}

/** Binary heap of boundaries by priority, highest first. Each boundary is in it at most once. */
class BoundaryQueue {
    private length = 0;
    private readonly items: Int32Array;
    /** Index of each boundary in `items`, or −1. */
    private readonly place: Int32Array;
    private readonly priority: Float32Array;

    constructor(capacity: number) {
        this.items = new Int32Array(capacity);
        this.place = new Int32Array(capacity).fill(-1);
        this.priority = new Float32Array(capacity);
    }

    /** Add a boundary, or change its priority. */
    set(e: number, priority: number) {
        this.priority[e] = priority;
        this.settle(e, this.place[e] < 0 ? this.length++ : this.place[e]);
    }

    remove(e: number) {
        const at = this.place[e];
        if (at < 0) return;
        this.place[e] = -1;
        const last = this.items[--this.length];
        if (last !== e) this.settle(last, at);
    }

    /** Take the boundary with the highest priority, or −1 when empty. */
    pop(): number {
        if (!this.length) return -1;
        const top = this.items[0];
        this.remove(top);
        return top;
    }

    /** Put a boundary at index `at`, then move it up or down to where it belongs. */
    private settle(e: number, at: number) {
        const { items, place, priority, length } = this,
            own = priority[e];
        while (at > 0) {
            const up = (at - 1) >> 1;
            if (priority[items[up]] >= own) break;
            place[(items[at] = items[up])] = at;
            at = up;
        }
        for (;;) {
            let child = 2 * at + 1;
            if (child >= length) break;
            if (child + 1 < length && priority[items[child + 1]] > priority[items[child]]) child++;
            if (priority[items[child]] <= own) break;
            place[(items[at] = items[child])] = at;
            at = child;
        }
        items[at] = e;
        place[e] = at;
    }
}
