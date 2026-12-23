import { getCapabilities, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import {
	alignTrailingMarkedLine, BLOCK_RE, CHROME_ITALIC, CLIP_MARK, COPY_DROP_LINE, copySkip, drawableText, drawLinks, LAYOUT_RE, OSC133_ZONE_END,
	OSC133_ZONE_FINAL, OSC133_ZONE_START, padRenderedLineToWidth, padToWidth, RESET, stripAnsi, terminalColumnCeiling,
	TRAILING_MARK, TRANSPARENT_RESET, WRAP_MARK,
} from "./ansi";
import { currentToolBranchAnsi, palette, toolBranchRenderCacheKey } from "./palette";
import { inView, isFullscreen, terminalOpensLinks } from "../session/scope";

// Pi's Markdown indents every code-block line by this much (theme.codeBlockIndent default).
const PI_CODE_BLOCK_INDENT = "  ";

type Finish<T> = (line: string, width: number) => T;

/**
 * What finishing made of each line. An answer is drawn again for every few characters that arrive, mostly with the same
 * lines, so its message keeps this while it streams. A line that the last drawing did not have drops out.
 */
export class LineCache {
	private made = new Map<Finish<any>, { width: number; last: Map<string, any>; now: Map<string, any> }>();

	/** Another drawing begins. */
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

function stripRenderedHeadingMarkers(line: string): string {
	if (!line.includes("###")) return line;
	return line.replace(/^((?:\x1b\[[0-9;]*m|[ \t])*)#{3,6}[ \t]*((?:\x1b\[[0-9;]*m)*)/, "$1$2").replace(/###/g, "");
}

const PLAIN_FENCE_LANGS = new Set(["text", "txt", "plain", "plaintext", ""]);

function parseRenderedFenceLine(line: string): { kind: "open" | "close"; language: string } | undefined {
	if (!line.includes("`")) return undefined;
	const plain = stripAnsi(line).trim();
	if (plain === "```") return { kind: "close", language: "" };
	if (!plain.startsWith("```")) return undefined;
	const rest = plain.slice(3).trim();
	if (rest.includes("`")) return undefined;
	return { kind: "open", language: rest };
}

function formatCodeBlockLanguageLabel(language: string): string {
	const raw = language.trim();
	if (!raw) return "";
	return raw.toLowerCase();
}

function mutedDotFill(count: number): string {
	if (count <= 0) return "";
	return `${palette().BORDER_COLOR}${"·".repeat(count)}${TRANSPARENT_RESET}`;
}

export function isCodeBoxChromeLine(line: string): boolean {
	const plain = stripAnsi(line).trim();
	if (!plain) return false;
	if (/^[╭╮╰╯│·\s]+$/.test(plain) && /[╭╮╰╯│]/.test(plain)) return true;
	if (/^╭/.test(plain) && /╮$/.test(plain)) return true;
	if (/^╰/.test(plain) && /╯$/.test(plain)) return true;
	return false;
}

function isUserMessageChromeLine(line: string): boolean {
	const plain = stripAnsi(line).trim();
	if (/^╭/.test(plain) && /╮$/.test(plain)) return true;
	if (/^╰/.test(plain) && /╯$/.test(plain)) return true;
	return false;
}

function isBorderedContentLine(line: string): boolean {
	const plain = stripAnsi(line).trim();
	return plain.startsWith("│") && plain.endsWith("│") && plain.length > 2;
}

function extractBorderedInnerForCopy(line: string): string {
	const plain = stripAnsi(line);
	const start = plain.indexOf("│");
	const end = plain.lastIndexOf("│");
	if (start === -1 || end <= start) return stripAnsi(line).trim();
	return plain.slice(start + 1, end).replace(/^\s+/, "").replace(/\s+$/, "");
}

export function applyTerminalCopyZones(lines: string[], cache?: LineCache): string[] {
	if (!Array.isArray(lines) || lines.length === 0) return lines;
	const out: string[] = [];
	let inZone = false;
	for (const line of lines) {
		const kind = cache ? cache.get(copyKind, line, 0) : copyKind(line);
		if (kind === "chrome") {
			if (inZone) {
				out[out.length - 1] += OSC133_ZONE_END;
				inZone = false;
			}
			out.push(line);
			continue;
		}
		if (kind === "blank") {
			out.push(line);
			continue;
		}
		if (!inZone) {
			out.push(`${OSC133_ZONE_START}${line}`);
			inZone = true;
		} else {
			out.push(line);
		}
	}
	if (inZone && out.length > 0) {
		out[out.length - 1] += OSC133_ZONE_END + OSC133_ZONE_FINAL;
	}
	return out;
}

function copyKind(line: string): "chrome" | "blank" | "text" {
	if (isCodeBoxChromeLine(line) || isUserMessageChromeLine(line)) return "chrome";
	return (isBorderedContentLine(line) ? extractBorderedInnerForCopy(line) : stripAnsi(line).trim()) ? "text" : "blank";
}

function roundedCodeBlockTop(width: number, language: string): string {
	const colors = palette();
	if (width <= 1) return `${colors.BORDER_COLOR}│${TRANSPARENT_RESET}`;
	const label = formatCodeBlockLanguageLabel(language);
	if (!label || width < 8) {
		const inner = Math.max(0, width - 2);
		return `${colors.BORDER_COLOR}╭${TRANSPARENT_RESET}${mutedDotFill(inner)}${colors.BORDER_COLOR}╮${TRANSPARENT_RESET}`;
	}
	const labelStyled = `${colors.CODE_BLOCK_LANG_FG}${CHROME_ITALIC}${label}${RESET}${TRANSPARENT_RESET}`;
	const labelW = visibleWidth(labelStyled);
	const dotCount = Math.max(0, width - 6 - labelW);
	return `${colors.BORDER_COLOR}╭· ${TRANSPARENT_RESET}${labelStyled} ${mutedDotFill(dotCount)}${colors.BORDER_COLOR} ╮${TRANSPARENT_RESET}`;
}

function roundedCodeBlockBottom(width: number): string {
	const colors = palette();
	if (width <= 1) return `${colors.BORDER_COLOR}│${TRANSPARENT_RESET}`;
	const inner = Math.max(0, width - 2);
	return `${colors.BORDER_COLOR}╰${TRANSPARENT_RESET}${mutedDotFill(inner)}${colors.BORDER_COLOR}╯${TRANSPARENT_RESET}`;
}

/** A line of code in its box; `width` is the box's. */
function borderedCodeBlockLine(line: string, width: number): string {
	const innerWidth = Math.max(1, width - 4);
	let content = line;
	if (visibleWidth(content) > innerWidth) {
		content = truncateToWidth(content, innerWidth, "", false);
	}
	const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(content)));
	const indent = content.startsWith(PI_CODE_BLOCK_INDENT) ? PI_CODE_BLOCK_INDENT : "";
	const code = content.slice(indent.length);
	// Borders and Pi's code indent stay out of copies; padding is trailing space after trimEnd.
	const left = copySkip(`${palette().BORDER_COLOR}│${TRANSPARENT_RESET} ${indent}`);
	const right = copySkip(` ${palette().BORDER_COLOR}│${TRANSPARENT_RESET}`);
	return padRenderedLineToWidth(`${left}${code}${padding}${right}`, width);
}

function boxRenderedCodeBlock(bodyLines: string[], language: string, width: number, cache?: LineCache): string[] {
	const safeWidth = Math.max(4, Number.isFinite(width) ? Math.floor(width) : 0);
	const dropLine = isFullscreen() ? COPY_DROP_LINE : "";
	return [
		padRenderedLineToWidth(`${dropLine}${roundedCodeBlockTop(safeWidth, language)}`, safeWidth),
		...bodyLines.map((line) => cache ? cache.get(borderedCodeBlockLine, line, safeWidth) : borderedCodeBlockLine(line, safeWidth)),
		padRenderedLineToWidth(`${dropLine}${roundedCodeBlockBottom(safeWidth)}`, safeWidth),
	];
}

export function sanitizeRenderedTextBlockLines(lines: readonly string[], width?: number, cache?: LineCache): string[] {
	const result: string[] = [];
	let i = 0;
	const canBox = typeof width === "number" && width > 0;
	while (i < lines.length) {
		const fence = parseRenderedFenceLine(lines[i]);
		if (fence?.kind === "open") {
			const language = fence.language;
			const hideBox = PLAIN_FENCE_LANGS.has(language.trim().toLowerCase());
			const body: string[] = [];
			i++;
			while (i < lines.length) {
				const close = parseRenderedFenceLine(lines[i]);
				if (close?.kind === "close") {
					i++;
					break;
				}
				body.push(lines[i]);
				i++;
			}
			if (!hideBox && canBox && (body.length > 0 || language.trim())) {
				result.push(...boxRenderedCodeBlock(body, language, width, cache));
			} else {
				result.push(...body.map(copySkipCodeIndent));
			}
			continue;
		}
		if (fence?.kind === "close") {
			i++;
			continue;
		}
		result.push(stripRenderedHeadingMarkers(lines[i]));
		i++;
	}
	return result;
}

export function borderLine(width: number): string {
	return `${palette().BORDER_COLOR}${"─".repeat(Math.max(1, width))}${TRANSPARENT_RESET}`;
}

function markedContinuationPrefix(prefix: string): string {
	const plain = stripAnsi(prefix);
	// Match bare leads (`├ `/`└ `/`│ `) and legacy armed forms (`├─ `/`└─ `/`│  `).
	const branchMatch = /^(\s*)(│  |│ |├─ |└─ |├ |└ )/.exec(plain);
	if (branchMatch) {
		const indent = branchMatch[1];
		// The last branch (└) has nothing below it: its wrapped lines continue under blank space.
		if (branchMatch[2].startsWith("└")) return `${indent}${" ".repeat(visibleWidth(branchMatch[2]))}`;
		// Keep the same structure width as the lead glyph so wraps stay aligned.
		const pad = Math.max(0, visibleWidth(branchMatch[2]) - 1);
		return `${indent}${currentToolBranchAnsi()}│${TRANSPARENT_RESET}${" ".repeat(pad)}`;
	}
	return " ".repeat(visibleWidth(prefix));
}

function wrapMarkedLine(line: string, width: number): string[] {
	const clipIndex = line.indexOf(CLIP_MARK);
	if (clipIndex !== -1) {
		const prefix = line.slice(0, clipIndex);
		const body = line.slice(clipIndex + CLIP_MARK.length);
		if (body.includes(TRAILING_MARK)) return [alignTrailingMarkedLine(`${prefix}${body}`, width)];
		const bodyWidth = Math.max(1, width - visibleWidth(prefix));
		if (visibleWidth(body) <= bodyWidth) return [`${prefix}${body}`];
		const hint = "…";
		return [`${prefix}${truncateToWidth(body, Math.max(0, bodyWidth - visibleWidth(hint)), "", false)}${hint}`];
	}
	const markerIndex = line.indexOf(WRAP_MARK);
	if (markerIndex === -1) return wrapTextWithAnsi(line, width);
	const prefix = line.slice(0, markerIndex);
	const body = line.slice(markerIndex + WRAP_MARK.length);
	const prefixWidth = visibleWidth(prefix);
	const bodyWidth = Math.max(1, width - prefixWidth);
	const wrapped = wrapTextWithAnsi(body, bodyWidth);
	const continuation = markedContinuationPrefix(prefix);
	return wrapped.map((part, index) => (index === 0 ? `${prefix}${part}` : `${continuation}${part}`));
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
		const branchKey = toolBranchRenderCacheKey();
		const links = getCapabilities().hyperlinks && terminalOpensLinks();
		const sameWidth = this.toolCachedWidth === width
			&& this.toolCachedLinks === links
			&& (this as any)._toolBranchCacheKey === branchKey
			&& (this as any)._toolBranchCacheEpoch === palette().epoch;
		if (
			this.toolCachedLines && sameWidth
			&& this.toolCachedValue === this.value
			&& this.drawn.every((_, index) => this.blocks[index] && this.isDrawn(index, this.blocks[index], width))
		) return this.toolCachedLines;
		this.toolCachedValue = this.value;
		this.toolCachedWidth = width;
		this.toolCachedLinks = links;
		(this as any)._toolBranchCacheKey = branchKey;
		(this as any)._toolBranchCacheEpoch = palette().epoch;
		if (!this.value || this.value.trim() === "") {
			this.setDrawn([]);
			return this.toolCachedLines = [];
		}
		const contentWidth = Math.max(1, width);
		const rendered: string[] = [];
		const drawn: DrawnBlock[] = [];
		for (const line of drawLinks(this.value, links).replace(/\t/g, "   ").split("\n")) {
			const mark = this.blocks.length === 0 ? null : BLOCK_RE.exec(line), index = Number(mark?.[1]), block = this.blocks[index];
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

/** Blocks hang from a branch: its indent and `│ `. */
const BLOCK_INSET = 4;

/** Never more than the real terminal has: see clampLineWidth. */
const blockRoom = (width: number): number => Math.min(width, terminalColumnCeiling() || width) - BLOCK_INSET;

function drawBlock(block: TextBlock, index: number, prefix: string, width: number): string[] {
	const room = blockRoom(width);
	if (room < 1) return [];
	const rows = block.draw(room, index);
	const pad = " ".repeat(Math.max(0, width - BLOCK_INSET - room));
	// The last branch ends at the block's last row.
	const lead = prefix.replace("└", "│");
	const drawn = rows.map((row, i) => (i === rows.length - 1 ? prefix : lead) + row + pad);
	// As Pi does with the lines it keeps: read whole, a string no longer holds the pieces it was made of.
	for (const row of drawn) Number(row);
	return drawn;
}

export function makeText(last: unknown, text: string, blocks?: readonly TextBlock[]): Text {
	const component = last instanceof ToolText ? last : new ToolText();
	component.setText(text, blocks);
	return component;
}
