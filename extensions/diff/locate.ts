import * as Diff from "diff";

/** Line comparisons one patch may take, some 10 ms: many equal lines fit almost anywhere. */
const MAX_COMPARISONS = 1_000_000;
/** The old file is laid out up to the last line of its patch, some 10 ms for this many. */
const MAX_LINE = 100_000;

export interface EditOperation {
	oldText: string;
	newText: string;
}

// Where an edit's diff starts in the old and the new file, plus the text it replaced if that is not oldText verbatim
// (a fuzzy match). Saved with the result: once the edit has run, the file no longer holds oldText to find these again.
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

/** Where each edit applies in a text, by Pi's matching rules, or null unless every one of them does exactly once. */
export function locateEdits(text: string, operations: EditOperation[]): SavedEditPreview[] | null {
	const content = normalizeToLf(stripBomText(text));
	const fuzzyContent = normalizeTextForFuzzyMatch(content);
	const edits = operations.map((edit, index) => {
		const oldText = normalizeToLf(edit.oldText);
		return { index, oldText, newText: normalizeToLf(edit.newText), fuzzy: normalizeTextForFuzzyMatch(oldText) };
	});
	if (edits.some(({ oldText, fuzzy }) => !oldText || fuzzyContent.split(fuzzy).length !== 2)) return null;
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

/** The same from the patch Pi saves with every edit, for results without a preview. */
export function locateInPatch(patch: string, operations: EditOperation[]): SavedEditPreview[] | null {
	try {
		return locateEdits(oldContentFromPatch(patch, operations), operations);
	} catch {
		return null;
	}
}

// The patch holds the old lines around each change, at their old line numbers. Lines it does not hold can match nothing.
function oldContentFromPatch(patch: string, operations: EditOperation[]): string {
	const known: string[] = [];
	const changes: number[] = [];
	for (const hunk of Diff.parsePatch(patch)[0]?.hunks ?? []) {
		if (hunk.oldStart + hunk.lines.length > MAX_LINE) throw new Error("too far into the file");
		let at = hunk.oldStart - 1;
		for (const line of hunk.lines) {
			if ((line[0] === "-" || line[0] === "+") && changes[changes.length - 1] !== at) changes.push(at);
			if (line[0] === " " || line[0] === "-") known[at++] = line.slice(1);
		}
	}
	changes.sort((a, b) => a - b);
	// The patch keeps 4 lines around a change. An oldText reaching further supplies the missing lines itself, but only if
	// it fits in exactly one place touching a change: a chance fit elsewhere would put the edit on the wrong line.
	const fuzzy = known.map(normalizeTextForFuzzyMatch);
	let comparisons = 0;
	for (const { oldText } of operations) {
		const own = normalizeToLf(oldText).split("\n");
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
		// An empty first or last piece is only the line break before or after oldText, not a line of its own.
		if (fits.length === 1) own.forEach((line, i) => { if (line || (i > 0 && i < last)) known[fits[0] + i] ??= line; });
	}
	return `${Array.from(known, (line) => line ?? "\u0000").join("\n")}\n`;
}
