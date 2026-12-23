import { getCapabilities, Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import {
	alignTrailingMarkedLine, BLOCK_RE, CHROME_ITALIC, CLIP_MARK, COPY_DROP_LINE, copySkip, cutToWidth, drawableText, drawLinks, FENCE_MARK, isBlankLine, KEEP_TAIL_MARK, LAYOUT_RE, OSC133_ZONE_END,
	OSC133_ZONE_FINAL, OSC133_ZONE_START, padToWidth, RESET, stripAnsi, withinTerminal,
	TRAILING_MARK, TRANSPARENT_RESET, WRAP_MARK, trimAnsiRight,
} from "./ansi";
import { currentToolBranchAnsi, palette } from "./palette";
import { backgroundMode, inView, isFullscreen, terminalOpensLinks } from "../session/scope";

/** What Pi puts before each line of code unless its theme says otherwise. */
const PI_CODE_BLOCK_INDENT = "  ";

/** A component of text that keeps its lines until its text, the width or the palette changes. */
export abstract class CachedText {
	private drawn?: { width: number; lines: string[] };
	private epoch?: number;

	invalidate(): void {
		this.drawn = undefined;
	}

	render(width: number): string[] {
		const { epoch } = palette();
		if (this.epoch !== epoch) {
			// The palette can change without Pi invalidating its components.
			this.epoch = epoch;
			this.invalidate();
		}
		if (this.drawn?.width !== width) this.drawn = { width, lines: width >= 1 ? this.draw(Math.floor(width)) : [""] };
		return this.drawn.lines;
	}

	protected abstract draw(width: number): string[];
}

type Finish<T> = (line: string, width: number) => T;

/**
 * Finished lines by their source line, for a message that streams: it is drawn again for every few characters that arrive,
 * and most of its lines stay the same. A line that the previous drawing did not use is dropped.
 */
export class LineCache {
	private made = new Map<Finish<any>, { width: number; last: Map<string, any>; now: Map<string, any> }>();

	/** Call it before each drawing. */
	next(): void {
		for (const lines of this.made.values()) {
			lines.last = lines.now;
			lines.now = new Map();
		}
	}

	get<T>(finish: Finish<T>, line: string, width: number): T {
		let lines = this.made.get(finish);
		if (lines?.width !== width) this.made.set(finish, lines = { width, last: new Map(), now: new Map() });
		let result = lines.now.get(line);
		if (result === undefined) lines.now.set(line, result = lines.last.get(line) ?? finish(line, width));
		return result;
	}
}

/** Leave Pi's code-block indent out of copies so code pastes at its own indentation. */
function copySkipCodeIndent(line: string): string {
	return line.startsWith(PI_CODE_BLOCK_INDENT)
		? `${copySkip(PI_CODE_BLOCK_INDENT)}${line.slice(PI_CODE_BLOCK_INDENT.length)}`
		: line;
}

/** Blocks that get no box. "" is for those that do not say what they hold. */
const PLAIN_FENCE_LANGS = new Set(["", "text", "txt", "plain", "plaintext"]);

/** What follows the ``` of a fence. Undefined behind the bar of a quote or the mark of a list item, which a box would lose. */
const fenceLabel = (line: string): string | undefined => /^\s*```(.*)$/.exec(stripAnsi(line))?.[1].trim();

const mutedDots = (count: number): string => count > 0 ? `${palette().BORDER_COLOR}${"·".repeat(count)}${TRANSPARENT_RESET}` : "";

export function isCodeBoxChromeLine(line: string): boolean {
	const plain = stripAnsi(line).trim();
	return (/^[╭╮╰╯│·\s]+$/.test(plain) && /[╭╮╰╯│]/.test(plain)) || /^╭.*╮$|^╰.*╯$/s.test(plain);
}

/** Marks the parts of a message for terminals that jump between them or copy one (OSC 133). A code box ends a part. */
export function applyTerminalCopyZones(lines: string[], cache?: LineCache): string[] {
	const out: string[] = [];
	let inZone = false;
	for (const line of lines) {
		const kind = cache ? cache.get(copyKind, line, 0) : copyKind(line);
		if (kind === "chrome" && inZone) {
			out[out.length - 1] += OSC133_ZONE_END;
			inZone = false;
		}
		const isStart: boolean = kind === "text" && !inZone;
		out.push(isStart ? OSC133_ZONE_START + line : line);
		inZone ||= isStart;
	}
	if (inZone) out[out.length - 1] += OSC133_ZONE_END + OSC133_ZONE_FINAL;
	return out;
}

function copyKind(line: string): "chrome" | "blank" | "text" {
	if (isCodeBoxChromeLine(line)) return "chrome";
	return isBlankLine(line) ? "blank" : "text";
}

function codeBoxTop(width: number, language: string): string {
	const { BORDER_COLOR, CODE_BLOCK_LANG_FG } = palette(), label = language.trim().toLowerCase();
	if (!label || width < visibleWidth(label) + 6) return codeBoxEdge("╭", "╮", width);
	return `${BORDER_COLOR}╭· ${TRANSPARENT_RESET}${CODE_BLOCK_LANG_FG}${CHROME_ITALIC}${label}${RESET}${TRANSPARENT_RESET} `
		+ `${mutedDots(width - 6 - visibleWidth(label))}${BORDER_COLOR} ╮${TRANSPARENT_RESET}`;
}

function codeBoxEdge(left: string, right: string, width: number): string {
	const { BORDER_COLOR } = palette();
	return `${BORDER_COLOR}${left}${TRANSPARENT_RESET}${mutedDots(width - 2)}${BORDER_COLOR}${right}${TRANSPARENT_RESET}`;
}

/** A line of code in its box; `width` is the box's. Pi has broken it for a room without borders, so it may need another row. */
function borderedCodeBlockRows(line: string, width: number): string[] {
	const innerWidth = Math.max(1, width - 4), code = trimAnsiRight(line);
	if (visibleWidth(code) <= innerWidth) return [borderedCodeBlockRow(code, innerWidth)];
	// Before a long word, wrapping would give the indent a row of its own.
	const [before] = /^(?:\x1b\[[0-9;]*m| )*/.exec(code)!, colors = before.replaceAll(" ", "");
	const indent = " ".repeat(Math.min(before.length - colors.length, Math.max(0, innerWidth - 4)));
	return wrapTextWithAnsi(colors + code.slice(before.length), innerWidth - indent.length)
		.map((part) => borderedCodeBlockRow(indent + part, innerWidth));
}

function borderedCodeBlockRow(content: string, innerWidth: number): string {
	const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(content)));
	const indent = content.startsWith(PI_CODE_BLOCK_INDENT) ? PI_CODE_BLOCK_INDENT : "";
	const code = content.slice(indent.length);
	const left = copySkip(`${palette().BORDER_COLOR}│${TRANSPARENT_RESET} ${indent}`);
	const right = copySkip(` ${palette().BORDER_COLOR}│${TRANSPARENT_RESET}`);
	return `${left}${code}${padding}${right}`;
}

function boxRenderedCodeBlock(result: string[], bodyLines: string[], language: string, room: number, cache?: LineCache): void {
	const width = Math.max(4, room);
	const dropLine = isFullscreen() ? COPY_DROP_LINE : "";
	result.push(dropLine + codeBoxTop(width, language));
	for (const line of bodyLines) {
		for (const row of cache ? cache.get(borderedCodeBlockRows, line, width) : borderedCodeBlockRows(line, width)) result.push(row);
	}
	result.push(dropLine + codeBoxEdge("╰", "╯", width));
}

/** Puts code blocks in a box instead of between Pi's fences. */
export function boxCodeBlocks(lines: readonly string[], width: number, cache?: LineCache): string[] {
	const result: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].includes(FENCE_MARK)) {
			result.push(lines[i]);
			continue;
		}
		// Pi marks both fences of every block, so they come in pairs. While a message streams, the last may be missing.
		const start = i, language = fenceLabel(lines[i]), body: string[] = [];
		while (++i < lines.length && !lines[i].includes(FENCE_MARK)) body.push(lines[i]);
		if (language === undefined) for (const line of lines.slice(start, i + 1)) result.push(line);
		else if (PLAIN_FENCE_LANGS.has(language.toLowerCase())) for (const line of body) result.push(copySkipCodeIndent(line));
		else boxRenderedCodeBlock(result, body, language, width, cache);
	}
	return result;
}

function borderLine(width: number): string {
	return `${palette().BORDER_COLOR}${"─".repeat(Math.max(1, width))}${TRANSPARENT_RESET}`;
}

/** A row without Pi's panel: below an empty line, and between two rules with `outlines`. */
export function framed(lines: string[], width: number, mode = backgroundMode()): string[] {
	const room = withinTerminal(width), rule = mode === "outlines" ? [borderLine(room)] : [];
	return [" ".repeat(room), ...rule, ...lines, ...rule];
}

/** The indent of the rows after the first one of a wrapped line. */
function continuationOf(prefix: string): string {
	const [, indent, lead] = /^(\s*)(│  |│ |├─ |└─ |├ |└ )/.exec(stripAnsi(prefix)) ?? [];
	if (!lead) return " ".repeat(visibleWidth(prefix));
	if (lead.startsWith("└")) return indent + " ".repeat(lead.length);
	return `${indent}${currentToolBranchAnsi()}│${TRANSPARENT_RESET}${" ".repeat(lead.length - 1)}`;
}

function wrapMarkedLine(line: string, width: number): string[] {
	const clipIndex = line.indexOf(CLIP_MARK);
	if (clipIndex !== -1) {
		const prefix = line.slice(0, clipIndex);
		const body = line.slice(clipIndex + CLIP_MARK.length);
		if (body.includes(TRAILING_MARK)) return [alignTrailingMarkedLine(`${prefix}${body}`, width)];
		const bodyWidth = Math.max(1, width - visibleWidth(prefix));
		const tailIndex = body.indexOf(KEEP_TAIL_MARK);
		if (tailIndex !== -1) {
			const left = body.slice(0, tailIndex);
			const right = body.slice(tailIndex + KEEP_TAIL_MARK.length);
			const rightWidth = visibleWidth(right);
			if (visibleWidth(left) + rightWidth <= bodyWidth) return [prefix + left + right];
			const leftBudget = bodyWidth - rightWidth;
			// On very narrow screens, keep the identity (dot + name + start of activity) instead of letting stats erase it.
			const minLeft = Math.min(20, Math.floor(bodyWidth * 0.5));
			if (leftBudget >= minLeft) return [prefix + cutToWidth(left, leftBudget, "…") + right];
			return [prefix + cutToWidth(left + right, bodyWidth, "…")];
		}
		return [prefix + (visibleWidth(body) <= bodyWidth ? body : `${cutToWidth(body, bodyWidth - 1, "")}…`)];
	}
	const markerIndex = line.indexOf(WRAP_MARK);
	if (markerIndex === -1) return wrapTextWithAnsi(line, width);
	const prefix = line.slice(0, markerIndex);
	const body = line.slice(markerIndex + WRAP_MARK.length);
	const bodyWidth = width - visibleWidth(prefix);
	// No room to hang under itself.
	if (bodyWidth < 2) return wrapTextWithAnsi(`${prefix}${body}`, width);
	const wrapped = wrapTextWithAnsi(body, bodyWidth);
	const continuation = continuationOf(prefix);
	return wrapped.map((part, index) => (index === 0 ? prefix : continuation) + part);
}

/** Rows that are laid out for the width they are drawn at, such as a diff. */
export interface TextBlock {
	/** With the same source and version, drawing it again gives the same rows. */
	readonly source: object;
	readonly version: string;
	layout(width: number): string;
	/** Rows of exactly this width. The index is its place among the blocks. */
	draw(width: number, index: number): string[];
	/** It was drawn, and now is not any longer. */
	hide(): void;
}

interface DrawnBlock {
	block: TextBlock;
	source: object;
	version: string;
	width: number;
	prefix: string;
	rows: string[];
}

export class ToolText extends Text {
	private value = "";
	private blocks: readonly TextBlock[] = [];
	private toolCachedValue?: string;
	private toolCachedWidth?: number;
	private toolCachedLinks?: boolean;
	private toolCachedEpoch?: number;
	private toolCachedLines?: string[];
	private drawn: DrawnBlock[] = [];

	constructor(text = "") {
		super("", 0, 0);
		this.setText(text);
	}

	setText(text: string, blocks: readonly TextBlock[] = []): void {
		this.value = drawableText(text);
		this.blocks = blocks;
	}

	invalidate(): void {
		this.toolCachedValue = undefined;
		this.toolCachedWidth = undefined;
		this.toolCachedLines = undefined;
	}

	private isDrawn(index: number, block: TextBlock, width: number): boolean {
		const drawn = this.drawn[index];
		return drawn?.source === block.source && drawn.version === block.version && drawn.width === width;
	}

	render(width: number): string[] {
		// Settings and colors as in the renderers: a row without a session takes none from a command that happens to run.
		return inView(undefined, () => this.renderInView(width));
	}

	private setDrawn(drawn: DrawnBlock[]): void {
		const shown = new Set(drawn.map((block) => block.source));
		for (const last of this.drawn) if (last && !shown.has(last.source)) last.block.hide();
		this.drawn = drawn;
	}

	private renderInView(width: number): string[] {
		const links = getCapabilities().hyperlinks && terminalOpensLinks();
		const sameWidth = this.toolCachedWidth === width
			&& this.toolCachedLinks === links
			&& this.toolCachedEpoch === palette().epoch;
		if (
			this.toolCachedLines && sameWidth
			&& this.toolCachedValue === this.value
			&& this.drawn.every((_, index) => this.blocks[index] && this.isDrawn(index, this.blocks[index], width))
		) return this.toolCachedLines;
		this.toolCachedValue = this.value;
		this.toolCachedWidth = width;
		this.toolCachedLinks = links;
		this.toolCachedEpoch = palette().epoch;
		if (!this.value || this.value.trim() === "") {
			this.setDrawn([]);
			return this.toolCachedLines = [];
		}
		const contentWidth = Math.max(1, width);
		const rendered: string[] = [];
		const drawn: DrawnBlock[] = [];
		for (const line of drawLinks(this.value, links).replace(/\t/g, "   ").split("\n")) {
			const mark = this.blocks.length === 0 ? null : BLOCK_RE.exec(line);
			const index = mark ? Number(mark[1]) : -1;
			const block = this.blocks[index];
			if (mark && block) {
				const prefix = line.slice(0, mark.index).replace(WRAP_MARK, "");
				// The header above changes while a call runs. Its diff does not.
				const last = this.drawn[index];
				drawn[index] = last?.prefix === prefix && this.isDrawn(index, block, width) ? last
					: { block, source: block.source, version: block.version, width, prefix, rows: drawBlock(block, index, prefix, width) };
				for (const row of drawn[index].rows) rendered.push(row);
				continue;
			}
			const text = this.blocks.length === 0 ? line
				: line.replace(LAYOUT_RE, (match, index) => this.blocks[index]?.layout(blockRoom(width)) ?? match);
			for (const part of wrapMarkedLine(text, contentWidth)) rendered.push(padToWidth(part, width));
		}
		this.setDrawn(drawn);
		return this.toolCachedLines = rendered;
	}
}

/** Makes V8 flatten a concatenated string, so that a kept line does not hold its pieces in memory. Pi does the same. */
const flattenString = (text: string): unknown => Number(text);

/** Blocks hang from a branch: its indent and `│ `. */
const BLOCK_INSET = 4;

const blockRoom = (width: number): number => withinTerminal(width) - BLOCK_INSET;

function drawBlock(block: TextBlock, index: number, prefix: string, width: number): string[] {
	const room = blockRoom(width);
	if (room < 1) return [];
	const rows = block.draw(room, index);
	// The last branch ends at the block's last row.
	const lead = prefix.replace("└", "│");
	const drawn = rows.map((row, i) => (i === rows.length - 1 ? prefix : lead) + row);
	for (const row of drawn) flattenString(row);
	return drawn;
}

export function makeText(last: unknown, text: string, blocks?: readonly TextBlock[]): Text {
	const component = last instanceof ToolText ? last : new ToolText();
	component.setText(text, blocks);
	return component;
}
