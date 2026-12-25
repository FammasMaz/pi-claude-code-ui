import { randomBytes } from "node:crypto";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { hyperlink, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { isFullscreen } from "../session/scope";
import { expandHome } from "../shared/bash-file-edit";

export const RESET = "\x1b[0m";
export const TRANSPARENT_BG = "\x1b[49m";
export const TRANSPARENT_RESET = `${RESET}${TRANSPARENT_BG}`;

export const CHROME_ITALIC = "\x1b[3m";
export const ANSI_RE = /\x1b\[[0-9;]*m/g;
export const ANSI_PRESENT_RE = /\x1b\[[0-9;]*m/;

// Marks inside of a row's text are private OSC strings: pi-tui treats them like any
// other escape, and the terminal writer strips what is left of them before output.
// The key is random, so no text of a file, a command or a model can hold one. Every
// copy of this module in the process has the same: /reload leaves rows of the last.
const keys = globalThis as typeof globalThis & { [key: symbol]: string | undefined };
const MARK_KEY = keys[Symbol.for("pi-claude-code-ui:mark-key")] ??= randomBytes(8).toString("hex");

// For copies of decoration (code box borders, ● / ❯ / ∴ gutters), read by the
// fullscreen selection patch. SKIP…END excludes the cells between them; DROP
// anywhere in a row leaves the whole row out.
export const COPY_MARK_PREFIX = `\x1b]8686;${MARK_KEY}`;
const markRe = (rest: string, flags = "") => new RegExp(`\\x1b\\]8686;${MARK_KEY}${rest}`, flags);
const COPY_SKIP_START = `${COPY_MARK_PREFIX}s\x07`;
const COPY_SKIP_END = `${COPY_MARK_PREFIX}e\x07`;
export const COPY_DROP_LINE = `${COPY_MARK_PREFIX}d\x07`;
const COPY_MARK_RE = markRe("[a-z][^\\x07\\x1b]*\\x07", "g");
/** A click on its row opens the diff with that number. */
export const openMark = (index: number): string => `${COPY_MARK_PREFIX}o${index}\x07`;
const OPEN_MARK_RE = markRe("o(\\d+)\\x07");
/** With the address before the text of a link, without one after it. */
const LINK_RE = markRe(`l([^\\x07\\x1b]+)\\x07([^\\x1b]*)\\x1b\\]8686;${MARK_KEY}l\\x07`, "g");

/** What follows wraps under itself, or is cut at the end of the row. */
export const WRAP_MARK = `${COPY_MARK_PREFIX}w\x07`;
export const CLIP_MARK = `${COPY_MARK_PREFIX}c\x07`;
/** What follows goes to the end of the row if it is cut. */
export const TRAILING_MARK = `${COPY_MARK_PREFIX}t\x07  · `;
/** The number of a TextBlock: a line that stands for its rows, and a word for its layout. */
export const blockMark = (index: number): string => `${COPY_MARK_PREFIX}b${index}\x07`;
export const BLOCK_RE = markRe("b(\\d+)\\x07");
export const layoutMark = (index: number): string => `${COPY_MARK_PREFIX}y${index}\x07`;
export const LAYOUT_RE = markRe("y(\\d+)\\x07", "g");
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

export function stripAnsi(text: string): string {
	return stripCopyMarks(text.replace(ANSI_RE, ""));
}

export function stripCopyMarks(text: string): string {
	return text.includes(COPY_MARK_PREFIX) ? text.replace(COPY_MARK_RE, "") : text;
}

/** The number in a row's openMark. */
export function markedToOpen(line: string): number | undefined {
	const match = line.includes(COPY_MARK_PREFIX) ? OPEN_MARK_RE.exec(line) : null;
	return match ? Number(match[1]) : undefined;
}

const CONTROLS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/** Colors and our marks in the first group, or else a control character. */
const DRAWABLE_RE = new RegExp(`(\\x1b\\[[0-9;:]*m|${COPY_MARK_RE.source})|[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f]`, "g");

/** Another program's text without what would move the cursor, change colors or have the terminal do something. */
export function withoutControls(text: string): string {
	if (!CONTROLS_RE.test(text)) return text;
	return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** The same for the output of a command, whose colors stay. Pi drops its carriage returns too. */
export const coloredText = (text: string): string =>
	text.replace(/\r/g, "").split(/(\x1b\[[0-9;:]*m)/).map((part, i) => i % 2 ? part : withoutControls(part)).join("");

export const plainText = (text: string): string => withoutControls(text).replace(/\t/g, "  ");

/** A row's text, with colors and marks but nothing else that a terminal obeys. What a model sent is part of it. */
export const drawableText = (text: string): string => text.replace(DRAWABLE_RE, "$1");

export function singleLine(text: string): string {
	return plainText(text).split("\n").map((line) => line.trim()).filter(Boolean).join(" ");
}

/** Mark decoration so fullscreen copies leave it out. In regular mode the terminal copies, and Pi draws all again when the mode changes. */
export function copySkip(text: string): string {
	return text && isFullscreen() ? `${COPY_SKIP_START}${text}${COPY_SKIP_END}` : text;
}

/** A selected slice with its SKIP…END spans removed; other escapes stay for the caller to strip. */
export function removeCopySkipped(slice: string): string {
	if (!slice.includes(COPY_MARK_PREFIX)) return slice;
	let out = "";
	let skipping = false;
	let i = 0;
	while (i < slice.length) {
		const at = slice.indexOf(COPY_MARK_PREFIX, i);
		const stop = at === -1 ? slice.length : at;
		if (!skipping) out += slice.slice(i, stop);
		if (at === -1) break;
		const kind = slice[at + COPY_MARK_PREFIX.length];
		if (kind === "s") skipping = true;
		else if (kind === "e") skipping = false;
		const end = slice.indexOf("\x07", at);
		if (end === -1) break;
		i = end + 1;
	}
	return out;
}

export function padRenderedLineToWidth(line: string, width: number): string {
	if (width <= 0) return "";
	const ceiling = Math.min(width, terminalColumnCeiling() || width);
	const gap = ceiling - visibleWidth(line);
	if (gap <= 0) return line;
	return line + " ".repeat(gap);
}

export function isBlankLine(text: string): boolean {
	return stripAnsi(text).trim().length === 0;
}

export function terminalColumnCeiling(): number {
	const cols = typeof process !== "undefined" ? process.stdout?.columns : undefined;
	return Number.isFinite(cols) && (cols as number) > 0 ? (cols as number) : 0;
}

export function clampLineWidth(line: string, width: number): string {
	if (width <= 0) return "";
	// Hard ceiling: never emit a line wider than the real terminal. pi sometimes
	// hands renderers a width wider than stdout.columns (e.g. content later placed
	// in a narrower side panel), which trips pi's render width-assertion crash.
	const ceiling = Math.min(width, terminalColumnCeiling() || width);
	if (ceiling <= 0) return "";
	return visibleWidth(line) > ceiling ? truncateToWidth(line, ceiling) : line;
}

export function isTerminalImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

export function normalizeLeadingCheckGlyph(line: string): string {
	return line.replace(/^((?:\x1b\[[0-9;]*m|[ \t]|[├└│─])*)[✓✔]((?:\x1b\[[0-9;]*m)*)(?=\s)/, "$1●$2");
}

export function stripOuterBackgroundAnsi(line: string): string {
	return line
		.replace(/^\x1b\[(?:49|4[0-7]|10[0-7]|48;5;\d+|48;2;\d+;\d+;\d+)m/, "")
		.replace(/\x1b\[49m$/, "");
}

function firstImageBlockStart(lines: string[]): number {
	const imageLineIndex = lines.findIndex(isTerminalImageLine);
	if (imageLineIndex === -1) return -1;
	let start = imageLineIndex;
	while (start > 0 && isBlankLine(lines[start - 1])) start--;
	return start;
}

export function splitRenderedImageBlock(lines: string[]): { textLines: string[]; imageLines: string[] } {
	const imageStart = firstImageBlockStart(lines);
	if (imageStart === -1) return { textLines: lines, imageLines: [] };
	const textLines = lines.slice(0, imageStart);
	while (textLines.length > 0 && isBlankLine(textLines[textLines.length - 1])) textLines.pop();
	return { textLines, imageLines: lines.slice(imageStart) };
}

/** Remove up to `count` leading spaces, keeping any escape codes in front of them. */
export function trimAnsiLeftBy(text: string, count: number): string {
	let current = text;
	for (let i = 0; i < count; i++) {
		const next = current.replace(/^((?:\x1b\[[0-9;]*m)*) /, "$1");
		if (next === current) break;
		current = next;
	}
	return current;
}

export function trimAnsiLeft(text: string): string {
	let current = text;
	while (true) {
		const next = current.replace(/^((?:\x1b\[[0-9;]*m)*)[ \t]+/, "$1");
		if (next === current) return current;
		current = next;
	}
}

export function alignTrailingMarkedLine(line: string, width: number): string {
	const markerIndex = line.indexOf(TRAILING_MARK);
	if (markerIndex === -1) return clampLineWidth(line, width);
	const safeWidth = Math.max(1, width);
	const left = line.slice(0, markerIndex);
	const right = line.slice(markerIndex + TRAILING_MARK.length);
	const rightWidth = visibleWidth(right);
	if (rightWidth >= safeWidth) return truncateToWidth(right, safeWidth, "", false);
	const leftBudget = Math.max(0, safeWidth - rightWidth - 2);
	const clippedLeft = leftBudget > 0 ? truncateToWidth(left, leftBudget, "…", false) : "";
	const gap = Math.max(1, safeWidth - visibleWidth(clippedLeft) - rightWidth);
	return `${clippedLeft}${" ".repeat(gap)}${right}`;
}

/** Keep only the newest entries of a map that is filled per tool call and never retired otherwise. */
export function trimOldestEntries(map: Map<string, unknown>, limit: number): void {
	while (map.size > limit) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

export const OSC133_ZONE_START = "\x1b]133;A\x07";
export const OSC133_ZONE_END = "\x1b]133;B\x07";
export const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/** Brighten an existing color without changing its hue. */
export function brightenAnsi(baseAnsi: string): string {
	const rgb = parseAnsiRgb(baseAnsi);
	if (!rgb) return "\x1b[97m";
	const maximum = Math.max(rgb.r, rgb.g, rgb.b);
	if (maximum === 0) return baseAnsi;
	const scale = Math.min(1.12, 255 / maximum);
	const lift = (channel: number) => Math.round(channel * scale);
	return `\x1b[38;2;${lift(rgb.r)};${lift(rgb.g)};${lift(rgb.b)}m`;
}

export function brightenRenderedLine(line: string): string {
	return line.replace(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g, (_match, r, g, b) => brightenAnsi(`\x1b[38;2;${r};${g};${b}m`));
}

// Magic Context prefixes live assistant text with §N§ while the response is
// streaming and removes that metadata on message_end. Keep the transient tag
// out of the display without mutating the message used by context management.
const MAGIC_CONTEXT_TAG_LINE_PREFIX = /(^|\r?\n)[ \t]*(?:§\d+§[ \t]*)+/g;

export function stripTransientMagicContextTags(text: string): string {
	return text.replace(MAGIC_CONTEXT_TAG_LINE_PREFIX, "$1");
}

// Tool results can carry transient Magic Context tags too (live-prefixed output
// chunks). Renderers must see sanitized text WITHOUT mutating this.result — the
// result object is the stored message used by context management. Clone blocks
// only when a tag is actually present so the common path stays zero-cost.
export function sanitizeToolResultForDisplay(result: any): any {
	if (!result || !Array.isArray(result.content)) return result;
	let changed = false;
	const content = result.content.map((block: any) => {
		if (block && typeof block.text === "string") {
			const stripped = stripTransientMagicContextTags(block.text);
			if (stripped !== block.text) {
				changed = true;
				return { ...block, text: stripped };
			}
		}
		return block;
	});
	return changed ? { ...result, content } : result;
}

export function trimRenderedBlankLines(lines: string[]): string[] {
	let start = 0;
	while (start < lines.length && isBlankLine(lines[start])) start++;
	let end = lines.length - 1;
	while (end >= start && isBlankLine(lines[end])) end--;
	return start <= end ? lines.slice(start, end + 1) : [];
}

export function stripOsc133Zones(line: string): string {
	return line
		.replace(OSC133_ZONE_START, "")
		.replace(OSC133_ZONE_END, "")
		.replace(OSC133_ZONE_FINAL, "");
}

export function stripBackgroundAnsi(text: string): string {
	return text.replace(/\x1b\[([0-9;]*)m/g, (_match, paramsText: string) => {
		const params = paramsText === "" ? ["0"] : paramsText.split(";");
		const kept: string[] = [];
		for (let i = 0; i < params.length; i++) {
			const code = Number(params[i] || "0");
			if (code === 48) {
				const mode = Number(params[i + 1] || "0");
				i += mode === 2 ? 4 : mode === 5 ? 2 : 0;
				continue;
			}
			if (code === 49 || (code >= 40 && code <= 47) || (code >= 100 && code <= 107)) continue;
			kept.push(params[i]);
		}
		return kept.length === 0 ? "" : `\x1b[${kept.join(";")}m`;
	});
}

export function trimAnsiRight(text: string): string {
	let trimmed = text;
	while (true) {
		const next = trimmed.replace(/[ \t]+((?:\x1b\[[0-9;]*m)*)$/g, "$1");
		if (next === trimmed) return trimmed;
		trimmed = next;
	}
}

export function shortPath(cwd: string, filePath: string): string {
	if (!filePath) return "";
	const rel = relative(cwd, resolve(cwd, filePath));
	if (!rel.startsWith("..") && !rel.startsWith("/")) return rel || ".";
	const home = process.env.HOME ?? "";
	return home ? filePath.replace(home, "~") : filePath;
}

/** `shortPath` that ToolText turns into a link to the file, where the terminal opens links. */
export function linkedPath(cwd: string, filePath: string): string {
	const name = shortPath(cwd, filePath);
	// A line break would leave the link open. Whether an @ belongs to the name depends on pi and on what files there are.
	if (!name || /^@|[\x00-\x1f\x7f-\x9f]/.test(name)) return name;
	return `${COPY_MARK_PREFIX}l${pathToFileURL(resolve(cwd, expandHome(filePath))).href}\x07${name}${COPY_MARK_PREFIX}l\x07`;
}

export const drawLinks = (text: string, open: boolean): string =>
	text.includes(COPY_MARK_PREFIX) ? text.replace(LINK_RE, (_, url, name) => open ? hyperlink(name, url) : name) : text;

// SGR parameters that set a foreground color: 30–37, 39, 90–97, 38;5;n, 38;2;r;g;b.
export function stripForegroundAnsi(text: string): string {
	return text.replace(/\x1b\[([0-9;]*)m/g, (match, paramsText: string) => {
		if (paramsText === "") return match;
		const params = paramsText.split(";");
		const kept: string[] = [];
		for (let i = 0; i < params.length; i++) {
			const code = Number(params[i] || "0");
			if (code === 38) {
				const mode = Number(params[i + 1] || "0");
				i += mode === 2 ? 4 : mode === 5 ? 2 : 1;
				continue;
			}
			if ((code >= 30 && code <= 37) || code === 39 || (code >= 90 && code <= 97)) continue;
			kept.push(params[i]);
		}
		return kept.length === 0 ? "" : `\x1b[${kept.join(";")}m`;
	});
}

export function padToWidth(line: string, width: number): string {
	const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
	const clipped = clampLineWidth(line, safeWidth);
	const padding = Math.max(0, safeWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(padding)}`;
}

// 6x6x6 color cube channel values used by pi's 256color fallback.
const CUBE_VALUES = [0, 95, 135, 175, 215, 255];

function xterm256ToRgb(index: number): { r: number; g: number; b: number } | null {
	if (!Number.isInteger(index) || index < 0 || index > 255) return null;
	if (index < 16) {
		// Standard 16 ANSI colors — terminal-defined, approximate with VS Code defaults.
		const basic: Array<[number, number, number]> = [
			[0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0],
			[0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192],
			[128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0],
			[0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
		];
		const [r, g, b] = basic[index];
		return { r, g, b };
	}
	if (index < 232) {
		const i = index - 16;
		return {
			r: CUBE_VALUES[Math.floor(i / 36) % 6],
			g: CUBE_VALUES[Math.floor(i / 6) % 6],
			b: CUBE_VALUES[i % 6],
		};
	}
	const level = 8 + (index - 232) * 10;
	return { r: level, g: level, b: level };
}

export function parseAnsiRgb(ansi: string): { r: number; g: number; b: number } | null {
	if (!ansi) return null;
	const esc = "\u001b";
	// Truecolor: \e[38;2;R;G;Bm or \e[48;2;R;G;Bm
	const tc = ansi.match(new RegExp(`${esc}\\[(?:38|48);2;(\\d+);(\\d+);(\\d+)m`));
	if (tc) return { r: +tc[1], g: +tc[2], b: +tc[3] };
	// 256-color: \e[38;5;Nm or \e[48;5;Nm — happens on Apple Terminal, screen, etc.
	const idx = ansi.match(new RegExp(`${esc}\\[(?:38|48);5;(\\d+)m`));
	if (idx) return xterm256ToRgb(+idx[1]);
	return null;
}
