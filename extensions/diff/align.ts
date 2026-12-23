/** Steps one comparison may take, about 0.1 s at worst. Counted, not timed: every machine gets the same diff. */
export const COMPARE_WORK = 4_000_000;

const MAX_EDITS = 1000;
const MAX_PAIRS = 1_000_000;
/** What it costs to look a line up in a map, next to one step of a comparison. */
const LOOKUP = 4;

export interface Alignment {
	/** For each old line the new line it is, or -1. */
	pair: Int32Array;
	/** false: there may be a smaller diff than this one. */
	exact: boolean;
}

/**
 * Which lines two texts share, in order. `budget.work` is what is left for it and for later comparisons: nothing is
 * started that costs more, so a small comparison still works after one that was too large.
 */
export function alignLines(oldLines: readonly string[], newLines: readonly string[], budget: { work: number }): Alignment {
	const pair = new Int32Array(oldLines.length).fill(-1);
	let start = 0;
	while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) { pair[start] = start; start++; }
	if (start === oldLines.length || start === newLines.length) return { pair, exact: true };
	const cost = LOOKUP * (oldLines.length - start + newLines.length - start);
	if (cost > budget.work) {
		for (let i = oldLines.length - 1, j = newLines.length - 1; i >= start && j >= start && oldLines[i] === newLines[j]; i--, j--) pair[i] = j;
		return { pair, exact: false };
	}
	budget.work -= cost;

	const ids = new Map<string, number>();
	const number = (lines: readonly string[]) => {
		const out = new Int32Array(lines.length - start);
		for (let i = 0; i < out.length; i++) {
			let id = ids.get(lines[start + i]);
			if (id === undefined) ids.set(lines[start + i], id = ids.size);
			out[i] = id;
		}
		return out;
	};
	const a = number(oldLines), b = number(newLines);
	const sides = new Uint8Array(ids.size);
	for (const id of a) sides[id] |= 1;
	for (const id of b) sides[id] |= 2;
	// A line only one side has pairs with nothing. A rewrite is mostly such lines, and without them it is short.
	const shared = (ids: Int32Array) => {
		const at = new Int32Array(ids.length);
		let count = 0;
		for (let i = 0; i < ids.length; i++) if (sides[ids[i]] === 3) at[count++] = i;
		return at.subarray(0, count);
	};
	const atA = shared(a), atB = shared(b);

	const compare = new Comparison(budget);
	compare.onPair = (i, j) => { pair[start + i] = start + j; };
	const alone = a.length - atA.length + b.length - atB.length;
	if (alone <= MAX_EDITS && compare.fewEdits(a, b, 0, a.length, 0, b.length)) return { pair, exact: true };
	compare.onPair = (i, j) => { pair[start + atA[i]] = start + atB[j]; };
	return { pair, exact: compare.manyEdits(atA.map((i) => a[i]), atB.map((i) => b[i]), 0, atA.length, 0, atB.length, alone > 0) };
}

class Comparison {
	onPair: (i: number, j: number) => void = () => {};
	readonly budget: { work: number };
	constructor(budget: { work: number }) { this.budget = budget; }

	/**
	 * Myers' algorithm, choosing among equally small diffs as the `diff` package does. Time and memory grow with the
	 * square of the edits, so it gives up, without having paired anything, when there are many.
	 */
	fewEdits(a: Int32Array, b: Int32Array, a0: number, a1: number, b0: number, b1: number): boolean {
		const { budget } = this;
		const n = a1 - a0, m = b1 - b0;
		const max = Math.min(MAX_EDITS, n + m, Math.floor(Math.sqrt(Math.max(0, budget.work))));
		if (max === 0 || Math.abs(n - m) > max) return false;
		const NONE = -2;
		// How far into `a` the best path on each diagonal (old minus new position) got; `history` has it for every edit count.
		const reach = new Int32Array(2 * max + 3).fill(NONE), mid = max + 1;
		let history = new Int32Array(Math.min(1024, (max + 1) * (max + 2) / 2)), used = 0;
		const firsts: number[] = [], begins: number[] = [];
		const viaAdd = (del: number, add: number, k: number): boolean | undefined => {
			const canAdd = add !== NONE && add - k >= 0 && add - k < m, canDel = del !== NONE && del + 1 < n;
			return canAdd || canDel ? !canDel || (canAdd && del < add) : undefined;
		};
		let low = -max, high = max;
		for (let edits = 0; edits <= max; edits++) {
			let first = Math.max(low, -edits);
			if ((first + edits) & 1) first++;
			const last = Math.min(high, edits);
			firsts.push(first);
			begins.push(used);
			if (used + edits + 1 > history.length) {
				const larger = new Int32Array(history.length * 2 + edits);
				larger.set(history);
				history = larger;
			}
			for (let k = first; k <= last; k += 2) {
				let x = -1;
				if (edits > 0) {
					const del = reach[mid + k - 1], add = reach[mid + k + 1], adds = viaAdd(del, add, k);
					reach[mid + k - 1] = NONE;
					if (adds === undefined) {
						reach[mid + k] = history[used++] = NONE;
						continue;
					}
					x = adds ? add : del + 1;
				}
				const from = x;
				while (x + 1 < n && x - k + 1 < m && a[a0 + x + 1] === b[b0 + x - k + 1]) x++;
				budget.work -= 1 + ((x - from) >> 3);
				reach[mid + k] = history[used++] = x;
				if (x + 1 >= n && x - k + 1 >= m) {
					begins.push(used);
					const reached = (e: number, k: number) => {
						const at = begins[e] + ((k - firsts[e]) >> 1);
						return k < firsts[e] || at >= begins[e + 1] ? NONE : history[at];
					};
					for (let e = edits, d = k, end = x; e >= 0; e--) {
						const del = e ? reached(e - 1, d - 1) : NONE, add = e ? reached(e - 1, d + 1) : NONE;
						const adds = e > 0 && viaAdd(del, add, d);
						const begin = e === 0 ? -1 : adds ? add : del + 1;
						for (; end > begin; end--) this.onPair(a0 + end, b0 + end - d);
						end = adds ? add : del;
						d += adds ? 1 : -1;
					}
					return true;
				}
				if (budget.work <= 0) return false;
				if (x + 1 >= n) high = Math.min(high, k - 1);
				if (x - k + 1 >= m) low = Math.max(low, k + 1);
			}
		}
		return false;
	}

	/**
	 * Hunt and Szymanski's algorithm: its time grows with the pairs of equal lines, however many edits there are. With
	 * too many pairs the rarer lines are aligned first, then what lies between them. False: the result may not be minimal.
	 */
	manyEdits(a: Int32Array, b: Int32Array, a0: number, a1: number, b0: number, b1: number, mayBeFew = true): boolean {
		const { budget } = this;
		while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) this.onPair(a0++, b0++);
		while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) this.onPair(--a1, --b1);
		if (a0 === a1 || b0 === b1) return true;
		if (mayBeFew && this.fewEdits(a, b, a0, a1, b0, b1)) return true;
		const cost = LOOKUP * (a1 - a0 + b1 - b0);
		if (cost > budget.work) return false;
		budget.work -= cost;

		const times = new Map<number, number>(), places = new Map<number, number[]>();
		for (let i = a0; i < a1; i++) times.set(a[i], (times.get(a[i]) ?? 0) + 1);
		for (let j = b0; j < b1; j++) {
			if (!times.has(b[j])) continue;
			const list = places.get(b[j]);
			if (list) list.push(j);
			else places.set(b[j], [j]);
		}
		const limit = Math.min(MAX_PAIRS, budget.work);
		let pairs = 0;
		for (const [id, list] of places) pairs += list.length * times.get(id)!;
		const all = pairs <= limit;
		if (!all) {
			pairs = 0;
			for (const [id, count] of [...places].map(([id, list]) => [id, list.length * times.get(id)!]).sort((x, y) => x[1] - y[1])) {
				if (pairs + count <= limit) pairs += count;
				else places.delete(id);
			}
		}
		if (pairs === 0) return all;
		budget.work -= pairs;

		// ends[k]: the earliest new line that can end k + 1 pairs in order; nodes[k]: the pair that does.
		const longest = Math.min(a1 - a0, b1 - b0, pairs);
		const ends = new Int32Array(longest), nodes = new Int32Array(longest);
		const nodeA = new Int32Array(pairs), nodeB = new Int32Array(pairs), previous = new Int32Array(pairs);
		let length = 0, count = 0;
		for (let i = a0; i < a1; i++) {
			const list = places.get(a[i]);
			if (!list) continue;
			// The places go down, so each one searches only what is below the last.
			let high = length;
			for (let x = list.length - 1; x >= 0; x--) {
				const j = list[x];
				let low = 0;
				while (low < high) {
					const middle = (low + high) >> 1;
					if (ends[middle] < j) low = middle + 1;
					else high = middle;
				}
				if (low < length && ends[low] === j) continue;
				nodeA[count] = i;
				nodeB[count] = j;
				previous[count] = low ? nodes[low - 1] : -1;
				ends[low] = j;
				nodes[low] = count++;
				if (low === length) length++;
			}
		}
		let endA = a1, endB = b1;
		for (let node = nodes[length - 1]; ; node = previous[node]) {
			const i = node === -1 ? a0 - 1 : nodeA[node], j = node === -1 ? b0 - 1 : nodeB[node];
			if (!all) this.manyEdits(a, b, i + 1, endA, j + 1, endB);
			if (node === -1) return all;
			this.onPair(i, j);
			endA = i;
			endB = j;
		}
	}
}
