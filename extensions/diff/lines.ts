import { alignLines, COMPARE_WORK } from "./align";
import type { EditOperation } from "./locate";

export interface DiffLine {
	type: "add" | "del" | "ctx" | "sep";
	oldNum: number | null;
	newNum: number | null;
	content: string;
}

export interface ParsedDiff {
	lines: DiffLine[];
	added: number;
	removed: number;
	chars: number;
	/** Changed lines that were counted but not kept. */
	omitted?: number;
	/** The texts were too large to look for the smallest diff. */
	approximate?: true;
}

/** What one tool call may still spend on diffs. All its files share it. */
export interface DiffBudget {
	work: number;
	lines: number;
	chars: number;
}

/** Only the time is limited: for diffs that are drawn and not saved. */
export const drawnDiffBudget = (): DiffBudget => ({ work: COMPARE_WORK, lines: Infinity, chars: Infinity });
/** More than a row ever shows by default, at a few megabytes of session file at most. */
export const savedDiffBudget = (): DiffBudget => ({ work: COMPARE_WORK, lines: 20_000, chars: 2_000_000 });

const CONTEXT = 3;

function splitLines(text: string): string[] {
	const lines = text.split("\n");
	if (!lines[lines.length - 1]) lines.pop();
	return lines;
}

/** `lines`, where a last one without a line break is not the same as one with it. */
const comparable = (text: string, lines: string[]): string[] =>
	text.endsWith("\n") || lines.length === 0 ? lines : [...lines.slice(0, -1), `${lines[lines.length - 1]}\n`];

/** Old lines `fromOld` to `endOld` became new lines `fromNew` to `endNew`. Those before `toOld` and `toNew` are kept. */
interface Change {
	fromOld: number;
	toOld: number;
	endOld: number;
	fromNew: number;
	toNew: number;
	endNew: number;
}

function spend(budget: DiffBudget, line: string): boolean {
	if (budget.lines < 1 || budget.chars < line.length) return false;
	budget.lines--;
	budget.chars -= line.length;
	return true;
}

/** Of a change too large to keep whole, the start of both sides is kept, or of the one that fits. */
function keepChange(old: string[], now: string[], change: Change, budget: DiffBudget): void {
	const { fromOld, endOld, fromNew, endNew } = change;
	const firstNew = endNew > fromNew ? now[fromNew].length : Infinity;
	let size = 0, spareLines = 0, spareChars = 0;
	if (firstNew <= budget.chars) {
		for (let x = fromNew; x < endNew; x++) size += now[x].length;
		spareLines = Math.min(endNew - fromNew, budget.lines / 2);
		spareChars = Math.max(firstNew, Math.min(size, budget.chars / 2));
	}
	for (; change.toOld < endOld; change.toOld++) {
		const line = old[change.toOld], first = change.toOld === fromOld && spareLines > 0;
		if (budget.lines - 1 < (first ? 1 : spareLines) || budget.chars - line.length < (first ? firstNew : spareChars)) break;
		if (!spend(budget, line)) break;
	}
	while (change.toNew < endNew && spend(budget, now[change.toNew])) change.toNew++;
}

/** All changes, counted, and those the budget keeps. Context goes no further than old line `end`. */
function keepChanges(old: string[], now: string[], pair: ArrayLike<number>, budget: DiffBudget) {
	const changes: Change[] = [];
	let added = 0, removed = 0, kept = 0, full = false, end = old.length;
	for (let i = 0, j = 0; i < old.length || j < now.length;) {
		if (i < old.length && pair[i] === j) {
			i++;
			j++;
			continue;
		}
		const fromOld = i, fromNew = j;
		while (i < old.length && pair[i] === -1) i++;
		j = i < old.length ? pair[i] : now.length;
		removed += i - fromOld;
		added += j - fromNew;
		if (full) continue;

		// A line separates it from the change before.
		const separator = changes.length > 0 ? 1 : 0;
		budget.lines -= separator;
		const change = { fromOld, toOld: fromOld, endOld: i, fromNew, toNew: fromNew, endNew: j };
		keepChange(old, now, change, budget);
		const keeps = change.toOld - fromOld + change.toNew - fromNew;
		kept += keeps;
		full = keeps < i - fromOld + j - fromNew;
		if (full) end = keeps ? i : fromOld;
		if (keeps) changes.push(change);
		else budget.lines += separator;
	}
	return { changes, added, removed, omitted: added + removed - kept, end };
}

/** The kept changes as lines, with as much around them as the budget still has. */
function withContext(old: string[], now: string[], changes: Change[], end: number, budget: DiffBudget): DiffLine[] {
	const lines: DiffLine[] = [];
	let from = 0, shift = 0;
	const context = (x: number, end: number) => {
		for (; x < end; x++) lines.push({ type: "ctx", oldNum: x + 1, newNum: x + 1 + shift, content: old[x] });
	};
	for (let n = 0; n <= changes.length; n++) {
		const change = changes[n], to = change ? change.fromOld : end;
		let after = from, before = to, whole = false;
		if (n > 0 && change && to - from <= 2 * CONTEXT) {
			let size = 0;
			for (let x = from; x < to; x++) size += old[x].length;
			// Without a gap there is no separator, and its line is free.
			whole = to - from <= budget.lines + 1 && size <= budget.chars;
			if (whole) budget.lines++;
		}
		if (n > 0) while (after < (whole ? to : Math.min(to, from + CONTEXT)) && spend(budget, old[after])) after++;
		if (change) while (before > Math.max(after, to - CONTEXT) && spend(budget, old[before - 1])) before--;
		context(from, after);
		if (n > 0 && change && before > after) lines.push({ type: "sep", oldNum: null, newNum: before - after, content: "" });
		context(before, to);
		if (!change) break;
		for (let x = change.fromOld; x < change.toOld; x++) lines.push({ type: "del", oldNum: x + 1, newNum: null, content: old[x] });
		for (let x = change.fromNew; x < change.toNew; x++) lines.push({ type: "add", oldNum: null, newNum: x + 1, content: now[x] });
		from = change.endOld;
		shift = change.endNew - change.endOld;
	}
	return lines;
}

export function parseDiff(oldContent: string, newContent: string, budget = drawnDiffBudget()): ParsedDiff {
	const chars = oldContent.length + newContent.length;
	if (oldContent === newContent) return { lines: [], added: 0, removed: 0, chars };
	const old = splitLines(oldContent), now = splitLines(newContent);
	const { pair, exact } = alignLines(comparable(oldContent, old), comparable(newContent, now), budget);
	// Changes are paid for before the lines around any of them.
	const { changes, added, removed, omitted, end } = keepChanges(old, now, pair, budget);
	const lines = withContext(old, now, changes, end, budget);
	return { lines, added, removed, chars, ...(omitted > 0 && { omitted }), ...(!exact && { approximate: true as const }) };
}

/** The diffs one tool call saves. Each file may use its share of what is left, so that a large one leaves room for the rest. */
export function savedDiffs(files: { before: string | null; after: string }[]): ParsedDiff[] {
	const budget = savedDiffBudget();
	return files.map(({ before, after }, i) => {
		const lines = Math.floor(budget.lines / (files.length - i)), chars = Math.floor(budget.chars / (files.length - i));
		const share = { work: budget.work, lines, chars };
		const diff = parseDiff(before ?? "", after, share);
		budget.work = share.work;
		budget.lines -= lines - share.lines;
		budget.chars -= chars - share.chars;
		return diff;
	});
}

// Pi also takes the edits as a JSON string, as a single object and as a top-level pair. It rewrites the first two in the
// arguments of a live row, but a stored call still has them as the model wrote them.
export function getEditOperations(input: any): EditOperation[] {
	let edits = input?.edits;
	if (typeof edits === "string") {
		try { edits = JSON.parse(edits); } catch { /* Still streaming. */ }
	}
	return [...(Array.isArray(edits) ? edits : [edits]), input]
		.map((edit: any) => ({
			oldText: typeof edit?.oldText === "string" ? edit.oldText : typeof edit?.old_text === "string" ? edit.old_text : "",
			newText: typeof edit?.newText === "string" ? edit.newText : typeof edit?.new_text === "string" ? edit.new_text : "",
		}))
		.filter((edit) => edit.oldText && edit.oldText !== edit.newText);
}

export function offsetParsedDiff(diff: ParsedDiff, oldOffset: number, newOffset = oldOffset): ParsedDiff {
	return {
		...diff,
		lines: diff.lines.map((line) =>
			line.type === "sep"
				? line
				: {
					...line,
					oldNum: line.oldNum === null ? null : line.oldNum + oldOffset,
					newNum: line.newNum === null ? null : line.newNum + newOffset,
				},
		),
	};
}

export function unnumberedDiff(diff: ParsedDiff): ParsedDiff {
	return { ...diff, lines: diff.lines.map((line) => line.type === "sep" ? line : { ...line, oldNum: null, newNum: null }) };
}

export function getFirstChangedNewLine(diff: ParsedDiff): number {
	let currentNewLine = 0;
	for (let i = 0; i < diff.lines.length; i++) {
		const line = diff.lines[i];
		if (line.type === "sep") {
			currentNewLine = 0;
			continue;
		}
		if (line.type === "ctx") {
			currentNewLine = (line.newNum ?? currentNewLine) + 1;
			continue;
		}
		if (line.type === "add") return line.newNum ?? currentNewLine;
		if (currentNewLine > 0) return currentNewLine;
		const next = diff.lines.slice(i + 1).find((entry) => entry.type !== "sep" && entry.newNum !== null);
		if (next && next.newNum !== null) return next.newNum;
		return line.oldNum ?? 0;
	}
	return 0;
}

export function countDiffHunks(diff: ParsedDiff): number {
	return diff.lines.length === 0 ? 0 : diff.lines.filter((line) => line.type === "sep").length + 1;
}

function parsePatchBodyLine(rawLine: string): { marker: "+" | "-" | " "; content: string } {
	const marker = rawLine[0];
	if (marker === "+" || marker === "-" || marker === " ") return { marker, content: rawLine.slice(1) };
	return { marker: " ", content: rawLine };
}

function trimDiffSeparators(lines: DiffLine[]): DiffLine[] {
	const trimmed = [...lines];
	while (trimmed[0]?.type === "sep") trimmed.shift();
	while (trimmed[trimmed.length - 1]?.type === "sep") trimmed.pop();
	return trimmed;
}

export function parseApplyPatchUpdateDiff(lines: string[]): ParsedDiff {
	const diffLines: DiffLine[] = [];
	let added = 0;
	let removed = 0;
	let chars = 0;
	let oldLine: number | null = null;
	let newLine: number | null = null;

	for (const rawLine of lines) {
		if (rawLine.startsWith("*** Move to: ")) continue;
		if (rawLine.startsWith("@@")) {
			if (diffLines.length > 0 && diffLines[diffLines.length - 1]?.type !== "sep") {
				diffLines.push({ type: "sep", oldNum: null, newNum: null, content: "" });
			}
			// A number too long to be a line is none.
			const match = rawLine.match(/^@@\s*-(\d{1,8})(?:,\d+)?\s+\+(\d{1,8})(?:,\d+)?\s*@@/);
			oldLine = match ? Number.parseInt(match[1], 10) : null;
			newLine = match ? Number.parseInt(match[2], 10) : null;
			continue;
		}
		if (rawLine === "\\ No newline at end of file") continue;
		const { marker, content } = parsePatchBodyLine(rawLine);

		chars += content.length;
		if (marker === "+") {
			diffLines.push({ type: "add", oldNum: null, newNum: newLine, content });
			added++;
			if (newLine !== null) newLine++;
			continue;
		}
		if (marker === "-") {
			diffLines.push({ type: "del", oldNum: oldLine, newNum: null, content });
			removed++;
			if (oldLine !== null) oldLine++;
			continue;
		}
		diffLines.push({ type: "ctx", oldNum: oldLine, newNum: newLine, content });
		if (oldLine !== null) oldLine++;
		if (newLine !== null) newLine++;
	}

	return {
		lines: trimDiffSeparators(diffLines),
		added,
		removed,
		chars,
	};
}
