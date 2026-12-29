import { basename, extname } from "node:path";
import { getLanguageFromPath, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { BundledLanguage } from "shiki";

import type { DiffLine, ParsedDiff } from "../diff/lines";
import { cutToWidth, onBackground, openMark, TRANSPARENT_RESET } from "./ansi";
import { isExport, redrawFor } from "./components";
import { coloringRevision, diffColoring, stopColoring } from "./diff-color-queue";
import { displayed, type Ranges, type Shown, type Spans, type TokenStyle } from "./diff-colors";
import { diffCard, palette } from "./palette";
import type { RowContext } from "./row-state";
import type { TextBlock } from "./text";
import { inlineDetailHint } from "./tool-row";
import { expandedPreviewLimit, extraDetail, getMode, isClickable, readSettings } from "../session/scope";

const SPLIT_MIN_WIDTH = 150;
const SPLIT_MIN_CODE_WIDTH = 60;
const SPLIT_MAX_WRAP_RATIO = 0.2;
const SPLIT_MAX_WRAP_LINES = 8;
/** How many lines the choice of a layout looks at, so that opening a long diff seldom changes it. */
const SPLIT_SAMPLE = 150;
const MAX_WIDTH = 210;
/** With `diffLayout: "split"`. */
const FORCED_SPLIT_WRAP_ROWS = 8;

const D_BOLD = "\x1b[1m";
const D_DIM = "\x1b[2m";
const FG_DEFAULT = "\x1b[39m";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ASCII_PLAIN_RE = /^[\x20-\x7e]*$/;
/** Characters that never join with their neighbours. Those above ASCII take two columns. */
const CJK_PLAIN_RE = /^[\x20-\x7e\u3000-\u3029\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff\uac00-\ud7a3\uff01-\uff60]*$/;
/** What joins the character before it. */
const JOINS_RE = /^[\p{Grapheme_Extend}\p{Mc}\p{Emoji_Modifier}\u200d]/u;
const CELL_WIDTH_CACHE = new Map<string, number>();

/** Terminal columns for one grapheme cluster; CJK and emoji occupy two. */
function graphemeWidth(grapheme: string): number {
	if (grapheme.length === 1) {
		const code = grapheme.charCodeAt(0);
		if (code >= 0x20 && code <= 0x7e) return 1;
	}
	const cached = CELL_WIDTH_CACHE.get(grapheme);
	if (cached !== undefined) return cached;
	const measured = visibleWidth(grapheme);
	if (CELL_WIDTH_CACHE.size < 4096) CELL_WIDTH_CACHE.set(grapheme, measured);
	return measured;
}

/** The width of a cluster at the start of a row. A combining mark joins the space before it there, and may then take a column. */
const firstWidth = (grapheme: string, alone: number): number =>
	JOINS_RE.test(grapheme) ? graphemeWidth(` ${grapheme}`) - 1 : alone;

/** Where each row of a line ends and how many columns it leaves empty. The last one may be cut off. */
interface Rows {
	ends: number[];
	blanks: number[];
	cut: boolean;
}

/** Colors play no part here, so they never change how many rows a diff has. */
function wrap(text: string, width: number, maxRows: number): Rows {
	const ends: number[] = [], blanks: number[] = [];
	// If there is more, the last row keeps a column for the mark that says so.
	const lastWidth = width > 2 ? width - 1 : width;
	const end = (at: number, used: number) => {
		ends.push(at);
		blanks.push(width - used);
	};
	if (ASCII_PLAIN_RE.test(text)) {
		if (text.length <= width) return { ends: [text.length], blanks: [width - text.length], cut: false };
		let at = 0;
		for (; ends.length < maxRows - 1 && at + width < text.length; at += width) end(at + width, width);
		const left = text.length - at, cut = left > width;
		const used = cut ? lastWidth : left;
		end(at + used, used);
		return { ends, blanks, cut };
	}
	// What was added so far ends `at` and takes `used` columns of its row. The mark goes to `cutAt` if the text goes on.
	let at = 0, used = 0, rowStart = 0, cutAt = -1, cutUsed = 0;
	/**
	 * Adds the characters up to `next`, which are `cell` columns wide, or `first` at the start of a row. `alone`: in a row of
	 * their own. False if there is no row left for them.
	 */
	const add = (next: number, cell: number, first = cell, alone = false): boolean => {
		if (used > 0 || (alone && at > rowStart)) {
			const isLast = ends.length === maxRows - 1;
			if (isLast && cutAt === -1 && (alone || used + cell > lastWidth)) {
				cutAt = at;
				cutUsed = used;
			}
			if (alone || used + cell > width) {
				if (isLast) return false;
				end(at, used);
				used = 0;
				rowStart = at;
			}
		}
		used += at === rowStart ? first : cell;
		at = next;
		return true;
	};
	const addAll = (): boolean => {
		if (CJK_PLAIN_RE.test(text)) {
			for (let i = 0; i < text.length; i++) if (!add(i + 1, text.charCodeAt(i) > 0x7e ? 2 : 1)) return false;
			return true;
		}
		for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
			const cell = graphemeWidth(segment), first = firstWidth(segment, cell);
			if (Math.max(cell, first) <= Math.max(2, width)) {
				if (!add(index + segment.length, cell, first)) return false;
				continue;
			}
			// Marks such as a halfwidth ﾞ all join the character before them and still take a column each. Parts of such a
			// character are not as wide together as one by one, so each has a row of its own.
			const chars = [...segment], most = Math.max(1, Math.floor(width / 2));
			let next = index;
			for (let i = 0; i < chars.length; i += most) {
				const part = chars.slice(i, i + most).join(""), partWidth = graphemeWidth(part);
				next += part.length;
				if (!add(next, partWidth, firstWidth(part, partWidth), true)) return false;
			}
		}
		return true;
	};
	const cut = !addAll();
	if (cut) end(cutAt, cutUsed);
	else end(at, used);
	return { ends, blanks, cut };
}

interface Body {
	spans?: Spans;
	/** Changed words. */
	ranges?: Ranges;
	bg: string;
	wordBg?: string;
	dim?: boolean;
}

/** The rows of a line as `wrap` divided it, each as wide as was asked there. */
function paint(text: string, { ends, blanks, cut }: Rows, { spans, ranges = [], bg, wordBg = bg, dim }: Body): string[] {
	const { D_RST, FG_DIM } = palette();
	const base = dim ? bg + D_DIM : bg;
	const count = spans?.ends.length ?? 0;
	let at = 0, span = 0, range = 0;
	return ends.map((end, row) => {
		let out = base, style: TokenStyle | undefined, inWord = false;
		while (at < end) {
			while (span < count && spans!.ends[span] <= at) span++;
			while (range < ranges.length && ranges[range][1] <= at) range++;
			let next = end;
			const wanted = span < count ? spans!.styles[span] : undefined;
			if (wanted) next = Math.min(next, spans!.ends[span]);
			const word = range < ranges.length && ranges[range][0] <= at;
			if (range < ranges.length) next = Math.min(next, ranges[range][word ? 1 : 0]);
			if (word !== inWord) {
				out += word ? wordBg : bg;
				inWord = word;
			}
			if (wanted !== style) {
				if (style?.off) out += dim && style.bold ? style.off + D_DIM : style.off;
				out += wanted ? wanted.on : FG_DEFAULT;
				style = wanted;
			}
			out += text.slice(at, next);
			at = next;
		}
		const blank = blanks[row];
		// Below 0 where a single character is wider than the row.
		if (blank <= 0) return out + D_RST;
		out += (inWord ? bg : "") + (style?.off ?? "");
		return cut && row === ends.length - 1 ? `${out}${" ".repeat(blank - 1)}${D_RST}${FG_DIM}›${D_RST}` : `${out}${" ".repeat(blank)}${D_RST}`;
	});
}

/** Without a reset: the background goes on to the sign after it. */
function lnum(n: number | null, width: number, fg: string): string {
	return n === null ? " ".repeat(width) : `${fg}${String(n).padStart(width)}`;
}

export function summarizeDiff(added: number, removed: number, approximate?: boolean): string {
	const colors = palette();
	const parts: string[] = [];
	if (added > 0) parts.push(`${colors.FG_ADD}+${added}${colors.D_RST}`);
	if (removed > 0) parts.push(`${colors.FG_DEL}-${removed}${colors.D_RST}`);
	if (!parts.length) return `${colors.FG_DIM}no changes${colors.D_RST}`;
	if (approximate) parts.push(`${colors.FG_DIM}(approximate)${colors.D_RST}`);
	return parts.join(" ");
}

export function diffSummaryWithMeta(added: number, removed: number, hunks: number, mode: string, { omitted, approximate }: Pick<ParsedDiff, "omitted" | "approximate"> = {}): string {
	const colors = palette();
	const base = summarizeDiff(added, removed, approximate);
	const extras: string[] = [];
	if (hunks > 0) extras.push(`${colors.FG_DIM}${hunks} hunk${hunks === 1 ? "" : "s"}${colors.D_RST}`);
	if (mode) extras.push(`${colors.FG_DIM}${mode}${colors.D_RST}`);
	if (omitted) extras.push(`${colors.FG_DIM}${omitted} changed line${omitted === 1 ? "" : "s"} not saved${colors.D_RST}`);
	return extras.length ? `${base} ${colors.FG_DIM}•${colors.D_RST} ${extras.join(` ${colors.FG_DIM}•${colors.D_RST} `)}` : base;
}

/** The row below a diff that is not shown to its end. In a narrow one the hints are the first to go. */
function moreLines(count: number, expanded: boolean, width: number, index: number): string {
	const { BG_BASE, FG_DIM, D_RST } = palette();
	const all = ` • ${isClickable() ? "click or " : ""}/cc-tools diff to see all`;
	const hints = expanded ? [all + inlineDetailHint(true), all] : [inlineDetailHint(false)];
	const text = [...hints.map((hint) => `… (${count} more diff lines${hint})`), `… (${count} more lines)`, `… (+${count})`]
		.find((candidate) => visibleWidth(candidate) + 2 <= width) ?? "…";
	return `${expanded && isClickable() ? openMark(index) : ""}${BG_BASE}${FG_DIM}  ${text}${D_RST}${" ".repeat(Math.max(0, width - 2 - visibleWidth(text)))}`;
}

function diffRule(width: number): string {
	const colors = palette();
	return `${colors.BG_BASE}${colors.FG_RULE}${"─".repeat(width)}${colors.D_RST}`;
}

/** A loop, as a long diff has too many lines for the arguments of Math.max. */
function maxLineNumber(lines: DiffLine[], count = lines.length): number {
	let max = 0;
	for (let i = 0; i < count; i++) {
		max = Math.max(max, lines[i].oldNum ?? 0, lines[i].newNum ?? 0);
	}
	return max;
}

function diffLayout(): "auto" | "split" | "unified" {
	return getMode(readSettings().diffLayout, ["auto", "split", "unified"] as const, "auto");
}

function usesSplit(diff: ParsedDiff, width: number, limit: number): boolean {
	if (!diff.lines.length) return false;
	const layout = diffLayout();
	if (layout === "unified") return false;
	const { cw } = splitWidths(diff, width);
	// Forced split still needs room for both code columns; below that it would overflow the row.
	if (layout === "split") return cw >= 12;
	if (width < SPLIT_MIN_WIDTH || cw < SPLIT_MIN_CODE_WIDTH) return false;
	let contentLines = 0;
	let wrapCandidates = 0;
	const shown = Math.min(limit, diff.lines.length, SPLIT_SAMPLE);
	for (let i = 0; i < shown; i++) {
		const { type, content } = diff.lines[i];
		if (type === "sep") continue;
		contentLines++;
		// No character is wider than two columns, and most lines are short.
		if (content.length * 2 <= cw) continue;
		const text = displayed(content);
		if ((ASCII_PLAIN_RE.test(text) ? text.length : visibleWidth(text)) > cw && ++wrapCandidates >= SPLIT_MAX_WRAP_LINES) return false;
	}
	return contentLines === 0 || wrapCandidates / contentLines < SPLIT_MAX_WRAP_RATIO;
}

/** What pi's own table lacks, or names less exactly. Its other names are Shiki's too. */
const EXT_LANG = new Map(Object.entries<BundledLanguage>({
	mts: "typescript",
	cts: "typescript",
	tsx: "tsx",
	jsx: "jsx",
	jsonc: "jsonc",
	kts: "kotlin",
	dart: "dart",
	svelte: "svelte",
	vue: "vue",
}));

export function lang(filePath: string): BundledLanguage | undefined {
	return EXT_LANG.get(extname(filePath).slice(1).toLowerCase()) ?? getLanguageFromPath(basename(filePath)) as BundledLanguage | undefined;
}

interface Part {
	diff: ParsedDiff;
	/** Diff lines, or side by side rows of them. */
	from: number;
	to: number;
	/** The most rows of a long line. Infinity shows all of it. */
	maxRows: number;
	width: number;
	colors: (shown: Shown) => ReturnType<typeof diffColoring>;
}

const wrapRows = (width: number): number => width >= 180 ? 3 : width >= 120 ? 2 : 1;
const shownText = (content: string, maxRows: number): string => displayed(content, maxRows === Infinity ? Infinity : undefined);

/** The rows of the lines `from` to `to`. Those from `last` on are not looked at, not even for the width of the line numbers. */
function unifiedPart({ diff, from, to, last, maxRows, width, colors: colorsOf }: Part & { last: number }): string[][] {
	const colors = palette();
	const { lines } = diff;
	const nw = Math.max(2, String(maxLineNumber(lines, last)).length);
	const cw = Math.max(1, width - nw - 5);

	const shown: Shown = { old: 0, now: 0, pairs: [] };
	let oldAt = 0, newAt = 0;
	for (let i = 0; i < to; i++) {
		const { type } = lines[i];
		if (i === from) {
			oldAt = shown.old;
			newAt = shown.now;
		}
		if (type === "sep") continue;
		if (type !== "add") shown.old++;
		if (type !== "del") shown.now++;
	}
	// One line replaced by one other: worth telling which words changed. The other one may be next to the part.
	const isPair = (add: number) => add < last && lines[add]?.type === "add" && lines[add - 1]?.type === "del"
		&& lines[add - 2]?.type !== "del" && (add + 1 === last || lines[add + 1].type !== "add");
	for (let i = from, a = oldAt, b = newAt; i <= to; i++) {
		if (isPair(i)) shown.pairs.push([a - 1, b]);
		const type = lines[i]?.type;
		if (type === "ctx" || type === "del") a++;
		if (type === "ctx" || type === "add") b++;
	}
	const { old, now, words } = colorsOf(shown);

	const out: string[][] = [];
	const blankNumber = " ".repeat(nw + 2);
	const gutter = `${colors.D_RST}${colors.DIVIDER} `;
	for (let i = from; i < to; i++) {
		const { type, content, oldNum, newNum } = lines[i];
		if (type === "sep") {
			const label = (newNum && newNum > 0 ? ` ${newNum} unmodified lines ` : "···").slice(0, width);
			const size = Math.min(width, 72);
			const pad = Math.max(0, size - label.length - 2), left = Math.floor(pad / 2);
			out.push([`${colors.BG_BASE}${colors.FG_DIM}${"─".repeat(left)}${label}${"─".repeat(pad - left)}${colors.D_RST}${" ".repeat(Math.max(0, width - label.length - pad))}`]);
			continue;
		}
		const text = shownText(content, maxRows), rows = wrap(text, cw, maxRows);
		let border = `${colors.BG_BASE} `, number: string, body: string[];
		if (type === "ctx") {
			number = `${colors.BG_BASE}${lnum(newNum, nw, colors.FG_LNUM)}${colors.FG_DIM}  `;
			body = paint(text, rows, { spans: old.spans[oldAt], bg: colors.BG_BASE, dim: true });
			oldAt++;
			newAt++;
		} else if (type === "del") {
			border = `${colors.FG_DEL}▌${colors.D_RST}`;
			number = `${colors.BG_GUTTER_DEL}${lnum(oldNum, nw, colors.FG_DEL)}${colors.FG_DEL}${D_BOLD}- `;
			body = paint(text, rows, { spans: old.spans[oldAt], ranges: isPair(i + 1) ? words.get(oldAt)?.old : undefined, bg: colors.BG_DEL, wordBg: colors.BG_DEL_W });
			oldAt++;
		} else {
			border = `${colors.FG_ADD}▌${colors.D_RST}`;
			number = `${colors.BG_GUTTER_ADD}${lnum(newNum, nw, colors.FG_ADD)}${colors.FG_ADD}${D_BOLD}+ `;
			body = paint(text, rows, { spans: now.spans[newAt], ranges: isPair(i) ? words.get(oldAt - 1)?.now : undefined, bg: colors.BG_ADD, wordBg: colors.BG_ADD_W });
			newAt++;
		}
		const next = `${border}${type === "ctx" ? colors.BG_BASE : type === "del" ? colors.BG_GUTTER_DEL : colors.BG_GUTTER_ADD}${blankNumber}${gutter}`;
		body[0] = `${border}${number}${gutter}${body[0]}`;
		for (let r = 1; r < body.length; r++) body[r] = next + body[r];
		out.push(body);
	}
	return out;
}

/** How a width is divided between both sides, which are `half` wide each: line numbers and code. */
function splitWidths(diff: ParsedDiff, width: number) {
	const half = Math.floor((width - 1) / 2);
	const nw = Math.max(2, String(maxLineNumber(diff.lines)).length);
	return { half, nw, cw: half - nw - 5 };
}

/** The lines that stand side by side, by their index, or -1 for none. */
function eachPair(lines: DiffLine[], visit: (left: number, right: number) => void): void {
	for (let i = 0; i < lines.length;) {
		const { type } = lines[i];
		if (type !== "del" && type !== "add") {
			visit(i, i);
			i++;
			continue;
		}
		const dels = i;
		while (i < lines.length && lines[i].type === "del") i++;
		const adds = i;
		while (i < lines.length && lines[i].type === "add") i++;
		const rows = Math.max(adds - dels, i - adds);
		for (let j = 0; j < rows; j++) visit(dels + j < adds ? dels + j : -1, adds + j < i ? adds + j : -1);
	}
}

/** The rows of each pair of lines of the part, and how many pairs the whole diff has. */
function splitPart({ diff, from, to, maxRows, width, colors: colorsOf }: Part): { items: string[][]; size: number } {
	const colors = palette();
	const { lines } = diff, { half, nw, cw } = splitWidths(diff, width);

	const shown: Shown = { old: 0, now: 0, pairs: [] };
	const visible: Array<[left: DiffLine | undefined, right: DiffLine | undefined]> = [];
	let size = 0, oldAt = 0, newAt = 0;
	eachPair(lines, (leftAt, rightAt) => {
		const at = size++, left = lines[leftAt], right = lines[rightAt];
		if (at >= to) return;
		if (at === from) {
			oldAt = shown.old;
			newAt = shown.now;
		}
		if (at >= from) {
			visible.push([left, right]);
			if (left?.type === "del" && right) shown.pairs.push([shown.old, shown.now]);
		}
		if (left && left.type !== "sep") shown.old++;
		if (right && right.type !== "sep") shown.now++;
	});
	const { old, now, words } = colorsOf(shown);

	const divider = `${colors.FG_RULE}│${colors.D_RST} `;
	const blankNumber = " ".repeat(nw + 2);
	const missingGutter = ` ${colors.FG_STRIPE}${"╱".repeat(nw + 2)}${colors.D_RST}${divider}`;
	const missingBody = `${colors.BG_BASE}${colors.FG_STRIPE}${"╱".repeat(cw)}${colors.D_RST}`;
	const emptyBody = `${colors.BG_EMPTY}${" ".repeat(cw)}${colors.D_RST}`;
	const plainGutter = `${colors.BG_BASE} ${colors.FG_DIM}${blankNumber}${colors.D_RST}${divider}`;
	const rest = " ".repeat(width - 2 * half - 1);

	interface Half {
		first: string;
		next: string;
		body: string[];
		filler: string;
	}
	const missing: Half = { first: missingGutter, next: missingGutter, body: [missingBody], filler: missingBody };
	const side = (line: DiffLine | undefined, number: number | null | undefined, spans: Spans | undefined, ranges: Ranges | undefined): Half => {
		if (!line) return missing;
		if (line.type === "sep") {
			const label = truncateToWidth(line.newNum && line.newNum > 0 ? `··· ${line.newNum} lines ···` : "···", cw, "");
			return { first: plainGutter, next: plainGutter, body: [`${colors.BG_BASE}${colors.FG_DIM}${label.padEnd(cw)}${colors.D_RST}`], filler: emptyBody };
		}
		const text = shownText(line.content, maxRows), rows = wrap(text, cw, maxRows);
		if (line.type === "ctx") {
			const border = ` ${colors.BG_BASE}`;
			return {
				first: `${border}${lnum(number!, nw, colors.FG_LNUM)}${colors.FG_DIM}  ${colors.D_RST}${divider}`, next: `${border}${blankNumber}${colors.D_RST}${divider}`,
				body: paint(text, rows, { spans, bg: colors.BG_BASE, dim: true }), filler: emptyBody,
			};
		}
		const del = line.type === "del", fg = del ? colors.FG_DEL : colors.FG_ADD;
		const border = `${fg}▌${colors.D_RST}${del ? colors.BG_GUTTER_DEL : colors.BG_GUTTER_ADD}`;
		return {
			first: `${border}${lnum(number!, nw, fg)}${fg}${D_BOLD}${del ? "-" : "+"} ${colors.D_RST}${divider}`, next: `${border}${blankNumber}${colors.D_RST}${divider}`,
			body: paint(text, rows, { spans, ranges, bg: del ? colors.BG_DEL : colors.BG_ADD, wordBg: del ? colors.BG_DEL_W : colors.BG_ADD_W }), filler: emptyBody,
		};
	};
	const items = visible.map(([left, right]) => {
		const changed = left?.type === "del" && right?.type === "add" ? words.get(oldAt) : undefined;
		const a = side(left, left?.oldNum, old.spans[oldAt], changed?.old), b = side(right, right?.newNum, now.spans[newAt], changed?.now);
		if (left && left.type !== "sep") oldAt++;
		if (right && right.type !== "sep") newAt++;
		const rows: string[] = [];
		for (let r = 0; r < Math.max(a.body.length, b.body.length); r++) {
			rows.push(`${r ? a.next : a.first}${a.body[r] ?? a.filler}${colors.DIVIDER}${r ? b.next : b.first}${b.body[r] ?? b.filler}${rest}`);
		}
		return rows;
	});
	return { items, size };
}

type Preview = Pick<Part, "diff" | "width" | "colors"> & { limit: number; more: (count: number) => string };

function drawUnified({ limit, more, ...part }: Preview): string[] {
	const { diff: { lines }, width } = part, count = Math.min(limit, lines.length);
	const items = unifiedPart({ ...part, from: 0, to: count, last: count, maxRows: wrapRows(width) });
	return [diffRule(width), ...items.flat(), diffRule(width), ...lines.length > count ? [more(lines.length - count)] : []];
}

function drawSplit({ limit, more, ...part }: Preview): string[] {
	const { width } = part, colors = palette();
	const { half, nw } = splitWidths(part.diff, width);
	// On its own, split is only chosen where most lines fit. As a setting it halves the room of every diff, and the usual limit,
	// one row below 120 columns, would cut ordinary lines off. There is still a limit, because of minified files.
	const { items, size } = splitPart({ ...part, from: 0, to: limit, maxRows: diffLayout() === "split" ? FORCED_SPLIT_WRAP_ROWS : wrapRows(width) });
	const titleIndent = `${colors.BG_BASE}${" ".repeat(nw - 2)}`;
	const rule = `${diffRule(half)}${colors.FG_RULE}┊${colors.D_RST}${diffRule(half)}${" ".repeat(width - 2 * half - 1)}`;
	return [
		`${titleIndent}${colors.FG_DEL}${D_DIM}old${colors.D_RST}${" ".repeat(half - nw - 1)}${colors.FG_RULE}┊${colors.D_RST}${titleIndent}${colors.FG_ADD}${D_DIM}new${colors.D_RST}${" ".repeat(width - half - nw - 2)}`,
		rule, ...items.flat(), rule, ...size > items.length ? [more(size - items.length)] : [],
	];
}

/** Which of a call's changes to show, and how many lines of each. */
export function shownChanges<T extends { diff: ParsedDiff }>(changes: T[], ctx: RowContext): Array<T & { limit: number }> {
	if (ctx.expanded || isExport(ctx)) {
		const shares = expandedShares(changes.map(({ diff }) => diff), ctx);
		return changes.map((change, i) => ({ ...change, limit: shares[i] }));
	}
	const shown = changes.slice(0, 3);
	return shown.map((change) => ({ ...change, limit: shown.length === 1 ? 32 : Math.floor(60 / shown.length) }));
}

/** The lines each diff of a row may show when it is open. Small ones leave their rest to those after them. */
export function expandedShares(diffs: ParsedDiff[], ctx: RowContext): number[] {
	if (isExport(ctx)) return diffs.map(() => Infinity);
	let left = expandedPreviewLimit();
	return diffs.map(({ lines }, i) => {
		const share = Math.max(1, Math.floor(left / (diffs.length - i)));
		left -= Math.min(share, lines.length);
		return share;
	});
}

/** Checks a diff from a session file: its line numbers set the width of the gutter and go to the terminal as they are. */
export function isDrawable(diff: ParsedDiff | undefined): diff is ParsedDiff {
	if (!Array.isArray(diff?.lines)) return false;
	let drawable = checked.get(diff);
	if (drawable === undefined) {
		const { added, removed, omitted = 0 } = diff;
		drawable = [added, removed, omitted].every((count) => Number.isSafeInteger(count) && count >= 0) && diff.lines.every((line) => {
			const { type, content, oldNum, newNum } = line ?? {};
			return (type === "ctx" || type === "add" || type === "del" || type === "sep") && typeof content === "string"
				&& [oldNum, newNum].every((number) => number === null || (Number.isInteger(number) && number! >= 0 && number! < 1e9));
		});
		checked.set(diff, drawable);
	}
	return drawable;
}
const checked = new WeakMap<ParsedDiff, boolean>();

/** A diff to pass to makeText, which draws it where the text has `blockMark` with its place among the blocks. */
export function diffBlock(diff: ParsedDiff, language: BundledLanguage | undefined, limit: number, ctx: RowContext, unified = false): TextBlock {
	const expanded = ctx.expanded === true;
	const redraw = redrawFor(ctx), whole = isExport(ctx);
	// Pi catches what a renderer throws, but not what its component does while drawing: that would end Pi.
	const attempt = <T>(run: () => T, otherwise: T): T => {
		try {
			return run();
		} catch {
			return otherwise;
		}
	};
	const splits = (width: number) => !unified && usesSplit(diff, Math.min(width, MAX_WIDTH), limit);
	return {
		source: diff,
		hide: () => stopColoring(ctx.state, diff),
		get version() {
			return `${limit}:${expanded}:${extraDetail()}:${isClickable()}:${unified || diffLayout()}:${palette().epoch}:${coloringRevision(diff)}`;
		},
		layout: (width) => attempt(() => splits(width) ? "split" : "unified", ""),
		draw: (room, index) => attempt(() => {
			if (!diff.lines.length || !isDrawable(diff)) return [];
			const width = Math.min(room, MAX_WIDTH);
			const more = (count: number) => moreLines(count, expanded, width, index);
			return fit((splits(width) ? drawSplit : drawUnified)({ diff, limit, more, width, colors: (shown) => diffColoring(diff, language, shown, ctx.state, redraw, whole) }), room);
		}, []),
	};
}

function fit(rows: string[], room: number): string[] {
	// Too narrow for the line numbers and any code.
	if (room < 20) {
		rows = rows.map((row) => {
			const cut = cutToWidth(row, room, "");
			return cut + " ".repeat(room - visibleWidth(cut));
		});
	}
	const pad = " ".repeat(Math.max(0, room - MAX_WIDTH)), card = diffCard();
	if (card) return rows.map((row) => card + onBackground(row, card) + TRANSPARENT_RESET + pad);
	return pad ? rows.map((row) => row + pad) : rows;
}

/** One of the diffs of a row, as a window of its own shows it. */
export interface WholeDiff {
	title: string;
	diff: ParsedDiff;
	language: BundledLanguage | undefined;
	/** Never side by side: there is nothing on the other side. */
	unified?: boolean;
}

/** All of a diff at one width, every line in full. */
export interface Sheet {
	/** As long as it is the same, so are the rows. */
	version: string;
	layout: "split" | "unified";
	/** Lines, or side by side rows of them. */
	size: number;
	/** The rows of each of them. */
	draw(from: number, to: number): string[][];
	/** The first line of the diff that an item shows, and the item that shows a line. */
	lineOf(item: number): number;
	itemOf(line: number): number;
}

export function diffSheet({ diff, language, unified }: WholeDiff, room: number, last: Sheet | undefined, row: object, redraw: () => void): Sheet {
	const version = `${room}:${diffLayout()}:${palette().epoch}:${coloringRevision(diff)}`;
	if (last?.version === version) return last;
	const width = Math.min(room, MAX_WIDTH), { lines } = diff;
	// What was drawn before is still wanted: a row waits for one set of colors only.
	let wanted: Shown = { old: 0, now: 0, pairs: [] }, colored: ReturnType<typeof diffColoring> | undefined;
	const colors = ({ old, now, pairs }: Shown) => {
		wanted = {
			old: Math.max(wanted.old, old), now: Math.max(wanted.now, now),
			pairs: [...wanted.pairs.filter(([line]) => !colored?.words.has(line)), ...pairs],
		};
		return colored = diffColoring(diff, language, wanted, row, redraw);
	};
	const part = (from: number, to: number): Part => ({ diff, from, to, maxRows: Infinity, width, colors });
	if (unified || !usesSplit(diff, width, Infinity)) {
		return {
			version, layout: "unified", size: lines.length, lineOf: (item) => item, itemOf: (line) => line,
			draw: (from, to) => unifiedPart({ ...part(from, to), last: lines.length }).map((rows) => fit(rows, room)),
		};
	}
	const pairs: Array<[left: number, right: number]> = [];
	eachPair(lines, (left, right) => pairs.push([left, right]));
	return {
		version, layout: "split", size: pairs.length,
		lineOf: (item) => pairs[item][0] < 0 ? pairs[item][1] : pairs[item][0],
		itemOf: (line) => pairs.findIndex(([left, right]) => left === line || right === line),
		draw: (from, to) => splitPart(part(from, to)).items.map((rows) => fit(rows, room)),
	};
}

export function formatLineMeta(line: number, theme: Theme): string {
	return line > 0 ? ` ${theme.fg("muted", `at line ${line}`)}` : "";
}
