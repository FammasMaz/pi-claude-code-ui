import * as Diff from "diff";

/** Line comparisons one patch may take, some 10 ms: many equal lines fit almost anywhere. */
const MAX_COMPARISONS = 1_000_000;
/** The old file is laid out up to the last line of its patch, some 10 ms for this many. */
const MAX_LINE = 100_000;
/** Characters to search for edits at a time, a tenth of a second or so: that work cannot be interrupted. */
export const MAX_SEARCHED = 100_000_000;

export interface EditOperation {
	oldText: string;
	newText: string;
}

// Where an edit's diff starts in the old and the new file, plus the text it replaced if that is not oldText verbatim
// (a fuzzy match). Saved with the result unless there is one: once the edit has run, the file no longer holds oldText to find these again.
export interface SavedEditPreview {
	oldLine: number;
	newLine: number;
	oldText?: string;
}

export type EditInput = { path: string; edits: EditOperation[] };

/** Rows leave out the edits that change nothing. */
export const changes = (edits: EditOperation[]) => edits.filter(({ oldText, newText }) => oldText && oldText !== newText);

export const editKey = ({ path, edits }: EditInput) => JSON.stringify([path, changes(edits).map((edit) => [edit.oldText, edit.newText])]);

export function normalizeToLf(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripBomText(text: string): string {
	return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function normalizeTextForFuzzyMatch(text: string): string {
	return text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function countLineBreaks(text: string): number {
	return (text.match(/\n/g) ?? []).length;
}

function occursOnce(text: string, part: string): boolean {
	const at = text.indexOf(part);
	return at >= 0 && text.indexOf(part, at + part.length) < 0;
}

/** Where each edit applies in a text, by Pi's matching rules, or null unless every one of them does exactly once. */
export function locateEdits(text: string, operations: EditOperation[]): SavedEditPreview[] | null {
	const content = normalizeToLf(stripBomText(text));
	const fuzzyContent = normalizeTextForFuzzyMatch(content);
	const edits = operations.map((edit, index) => {
		const oldText = normalizeToLf(edit.oldText);
		return { index, oldText, newText: normalizeToLf(edit.newText), fuzzy: normalizeTextForFuzzyMatch(oldText) };
	});
	if (edits.some(({ oldText, fuzzy }) => !oldText || !occursOnce(fuzzyContent, fuzzy))) return null;
	// One fuzzy match is enough for Pi to look for all of them in the normalized text.
	const base = edits.every(({ oldText }) => content.includes(oldText)) ? content : fuzzyContent;
	const matches = edits.map(({ index, oldText, newText, fuzzy }) => {
		const found = base.includes(oldText) ? oldText : fuzzy;
		return { index, oldText, newText, found, start: base.indexOf(found) };
	}).sort((a, b) => a.start - b.start);
	if (matches.some(({ start }, i) => i > 0 && matches[i - 1].start + matches[i - 1].found.length > start)) return null;
	const lines: SavedEditPreview[] = Array(operations.length);
	let lineDelta = 0, oldLine = 1, counted = 0;
	for (const { index, oldText, newText, found, start } of matches) {
		oldLine += countLineBreaks(base.slice(counted, start));
		counted = start;
		lines[index] = { oldLine, newLine: oldLine + lineDelta, ...(found !== oldText && { oldText: found }) };
		lineDelta += countLineBreaks(newText) - countLineBreaks(found);
	}
	return lines;
}

/** What a patch has of the old and the new file, by line from 0, and where it changes the old one. */
interface PatchLines {
	old: string[];
	now: string[];
	from: number;
	changes: number[];
	/** Lines the new file has more than the old. */
	more: number;
	/** The last line of the old file is here and has no line break. */
	open: boolean;
	/** How many lines the old file has, if they end here. */
	end: number;
}

/**
 * The same from the patch Pi saves with every edit; `saved` is what was found before it ran. null if the edits at these
 * lines do not make that patch: around a rough match, Pi also rewrites quotes, dashes and spaces.
 */
export function locateInPatch(patch: string, operations: EditOperation[], saved?: SavedEditPreview[]): SavedEditPreview[] | null {
	try {
		if (operations.reduce((sum, { oldText }) => sum + oldText.length, patch.length) * operations.length > MAX_SEARCHED) return null;
		const lines = patchLines(patch), places = saved && checked(lines, operations, saved);
		if (places) return places;
		const found = locateEdits(oldContentFromPatch(lines, operations), operations);
		return found && checked(lines, operations, found);
	} catch {
		return null;
	}
}

function patchLines(patch: string): PatchLines {
	const old: string[] = [], now: string[] = [], changes: number[] = [];
	let from = Infinity, more = 0, open = false, end = Infinity;
	for (const hunk of Diff.parsePatch(patch)[0]?.hunks ?? []) {
		if (Math.max(hunk.oldStart, hunk.newStart) + hunk.lines.length > MAX_LINE) throw new Error("too far into the file");
		let at = hunk.oldStart - 1, to = hunk.newStart - 1;
		from = Math.min(from, at);
		for (const [i, line] of hunk.lines.entries()) {
			if (line[0] === "+") more++;
			if (line[0] === "-") more--;
			if (line[0] === "\\" && hunk.lines[i - 1]?.[0] !== "+") open = true;
			if ((line[0] === "-" || line[0] === "+") && changes[changes.length - 1] !== at) changes.push(at);
			if (line[0] === " " || line[0] === "-") old[at++] = line.slice(1);
			if (line[0] === " " || line[0] === "+") now[to++] = line.slice(1);
		}
		// Pi keeps 4 lines after a change where there are as many.
		const last = hunk.lines.filter((line) => line[0] !== "\\").slice(-4);
		if (last.length < 4 || last.some((line) => line[0] !== " ")) end = Math.min(end, at);
	}
	return { old, now, from, changes: changes.sort((a, b) => a - b), more, open, end };
}

/** Lines that an old text at `at` adds to the known ones. An empty first or last piece is only a line break, not a line of its own. */
function fill(known: string[], at: number, oldText: string): void {
	const own = normalizeToLf(oldText).split("\n");
	own.forEach((line, i) => { if (line || (i > 0 && i < own.length - 1)) known[at + i] ??= line; });
}

const countLines = (text: string): number => countLineBreaks(text) + (text && !text.endsWith("\n") ? 1 : 0);

/** The places if the edits there make the patch: all of its new lines, and as many as it has. */
function checked({ old, now, from, more, open, end }: PatchLines, operations: EditOperation[], places: SavedEditPreview[]): SavedEditPreview[] | null {
	if (places.some(({ oldText }) => oldText !== undefined)) return null;
	const known = old.slice();
	let seen = true;
	const edits = places.map(({ oldLine }, index) => {
		const line = oldLine - 1, oldText = normalizeToLf(operations[index].oldText);
		from = Math.min(from, line);
		// Lines the patch does not have are only as the edit says. One has to be there.
		seen &&= Array.from({ length: countLineBreaks(oldText) + 1 }, (_, i) => old[line + i]).some((text) => text !== undefined);
		fill(known, line, oldText);
		return { index, line, oldText, newText: normalizeToLf(operations[index].newText) };
	});
	if (!seen || known.length > end || known.length - from > MAX_LINE) return null;
	const lines = Array.from({ length: known.length - from }, (_, i) => known[from + i] ?? "\u0000");
	const text = lines.join("\n") + (open ? "" : "\n"), starts = [0];
	for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
	const found = edits.map((edit) => {
		const at = text.slice(starts[edit.line - from], starts[edit.line - from + 1] + edit.oldText.length).indexOf(edit.oldText);
		return { ...edit, start: at < 0 ? at : starts[edit.line - from] + at };
	}).sort((a, b) => a.start - b.start);
	const result: SavedEditPreview[] = Array(places.length);
	let made = "", at = 0, delta = 0;
	for (const { index, line, oldText, newText, start } of found) {
		if (start < at || start >= starts[line - from + 1]) return null;
		result[index] = { oldLine: line + 1, newLine: line + 1 + delta };
		delta += countLineBreaks(newText) - countLineBreaks(oldText);
		made += text.slice(at, start) + newText;
		at = start + oldText.length;
	}
	made += text.slice(at);
	const madeLines = made.split("\n");
	return countLines(made) - countLines(text) === more && now.every((line, i) => line === madeLines[i - from]) ? result : null;
}

// The patch holds the old lines around each change, at their old line numbers. Lines it does not hold can match nothing.
function oldContentFromPatch({ old, changes }: PatchLines, operations: EditOperation[]): string {
	const known = old.slice();
	// The patch keeps 4 lines around a change. An oldText reaching further supplies the missing lines itself, but only if
	// it fits in exactly one place touching a change: a chance fit elsewhere would put the edit on the wrong line.
	const fuzzy = known.map(normalizeTextForFuzzyMatch);
	let comparisons = 0;
	for (const { oldText } of operations) {
		const want = normalizeTextForFuzzyMatch(normalizeToLf(oldText)).split("\n");
		const last = want.length - 1;
		const fitsAt = (at: number): boolean => {
			let overlaps = false;
			return want.every((line, i) => {
				if (++comparisons > MAX_COMPARISONS) throw new Error("too many equal lines");
				const have = fuzzy[at + i];
				if (have === undefined) return true;
				overlaps = true;
				return i === 0 ? have.endsWith(line) : i === last ? have.startsWith(line) : have === line;
			}) && overlaps;
		};
		const fits: number[] = [];
		let at = 0;
		for (const change of changes) {
			if (fits.length > 1) break;
			// Most of the places at this change were already tried for the one before.
			for (at = Math.max(at, change - want.length); at <= change && fits.length < 2; at++) if (fitsAt(at)) fits.push(at);
		}
		if (fits.length === 1) fill(known, fits[0], oldText);
	}
	return `${Array.from(known, (line) => line ?? "\u0000").join("\n")}\n`;
}
