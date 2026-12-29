import { randomBytes } from "node:crypto";
import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hyperlink, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { isFullscreen } from "../session/scope";
import { expandHome } from "../shared/bash-file-edit";

export const RESET = "\x1b[0m";
export const TRANSPARENT_BG = "\x1b[49m";
export const TRANSPARENT_RESET = `${RESET}${TRANSPARENT_BG}`;

export const CHROME_ITALIC = "\x1b[3m";
export const ANSI_RE = /\x1b\[[0-9;:]*m/g;

// Marks in the text of a row are private OSC strings: to pi-tui they are escapes like any other, and what is left of them is
// taken out before the terminal gets it. Their key is random, so that no text of a file, a command or a model can hold one,
// and the same for each copy of this module in the process, as rows outlive a /reload.
const keys = globalThis as typeof globalThis & { [key: symbol]: string | undefined };
const MARK_KEY = keys[Symbol.for("pi-claude-code-ui:mark-key")] ??= randomBytes(8).toString("hex");

export const MARK_PREFIX = `\x1b]8686;${MARK_KEY}`;
const markRe = (rest: string, flags = "") => new RegExp(`\\x1b\\]8686;${MARK_KEY}${rest}`, flags);
/** Around borders and gutters: a selection copied in fullscreen mode leaves them out. */
const COPY_SKIP_START = `${MARK_PREFIX}s\x07`;
const COPY_SKIP_END = `${MARK_PREFIX}e\x07`;
/** A copied selection leaves out the whole row. */
export const COPY_DROP_LINE = `${MARK_PREFIX}d\x07`;
const MARK_RE = markRe("[a-z][^\\x07\\x1b]*\\x07", "g");
/** A click on its row opens the diff with that number. */
export const openMark = (index: number): string => `${MARK_PREFIX}o${index}\x07`;
const OPEN_MARK_RE = markRe("o(\\d+)\\x07");
/** Around the text of a link; only the first of the two marks holds the address. */
const LINK_RE = markRe(`l([^\\x07\\x1b]+)\\x07([^\\x1b]*)\\x1b\\]8686;${MARK_KEY}l\\x07`, "g");

/** What follows wraps under itself, or is cut at the end of the row. */
export const WRAP_MARK = `${MARK_PREFIX}w\x07`;
export const CLIP_MARK = `${MARK_PREFIX}c\x07`;
/** Inside a clipped line, what follows stays visible while what precedes it is cut. */
export const KEEP_TAIL_MARK = `${MARK_PREFIX}k\x07`;
/** What follows goes to the end of the row if it is cut. */
export const TRAILING_MARK = `${MARK_PREFIX}t\x07  · `;
/** At the start of the lines that Pi puts around a block of code. */
export const FENCE_MARK = `${MARK_PREFIX}f\x07`;
/** Placeholders for a TextBlock, by its number: a line that its rows replace, and a word that the name of its layout replaces. */
export const blockMark = (index: number): string => `${MARK_PREFIX}b${index}\x07`;
export const BLOCK_RE = markRe("b(\\d+)\\x07");
export const layoutMark = (index: number): string => `${MARK_PREFIX}y${index}\x07`;
export const LAYOUT_RE = markRe("y(\\d+)\\x07", "g");
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

export function stripAnsi(text: string): string {
	return stripMarks(text.replace(ANSI_RE, ""));
}

export function stripMarks(text: string): string {
	return text.includes(MARK_PREFIX) ? text.replace(MARK_RE, "") : text;
}

/** The number in a row's openMark. */
export function markedToOpen(line: string): number | undefined {
	const match = line.includes(MARK_PREFIX) ? OPEN_MARK_RE.exec(line) : null;
	return match ? Number(match[1]) : undefined;
}

const CONTROLS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/** Colors and our marks in the first group, or else a control character. */
const DRAWABLE_RE = new RegExp(`(\\x1b\\[[0-9;:]*m|${MARK_RE.source})|[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f]`, "g");

/** Strings such as OSC and DCS with what they hold, then CSI and all other sequences but colors, then single characters. */
const SEQUENCES = [
	/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)/g,
	/\x9b[0-?]*[ -/]*[@-~]?/g,
	/\x1b(?!\[[0-9;:]*m)(?:\[[0-?]*[ -/]*[@-~]?|[ -/]*[0-~]?)/g,
	/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/g,
];

const withoutSequences = (text: string): string =>
	CONTROLS_RE.test(text) ? SEQUENCES.reduce((rest, sequence) => rest.replace(sequence, ""), text.replace(/\r\n?/g, "\n")) : text;

export const withoutColors = (text: string): string => text.replace(ANSI_RE, "");

/** Another program's text without what would move the cursor or have the terminal do something, and without colors. */
export const withoutControls = (text: string): string => withoutColors(withoutSequences(text));

/** The same with its colors. No line's colors run into what follows it, and a blank line has none. */
export function coloredText(text: string): string {
	const shown = withoutSequences(text);
	if (!shown.includes("\x1b")) return shown;
	return shown.split("\n").map((line) => {
		if (!line.includes("\x1b")) return line;
		const bare = withoutColors(line);
		return bare.trim() ? line + RESET : bare;
	}).join("\n");
}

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
	if (!slice.includes(MARK_PREFIX)) return slice;
	let out = "";
	let skipping = false;
	let i = 0;
	while (i < slice.length) {
		const at = slice.indexOf(MARK_PREFIX, i);
		const stop = at === -1 ? slice.length : at;
		if (!skipping) out += slice.slice(i, stop);
		if (at === -1) break;
		const kind = slice[at + MARK_PREFIX.length];
		if (kind === "s") skipping = true;
		else if (kind === "e") skipping = false;
		const end = slice.indexOf("\x07", at);
		if (end === -1) break;
		i = end + 1;
	}
	return out;
}

export function isBlankLine(text: string): boolean {
	return stripAnsi(text).trim().length === 0;
}

/**
 * At most as wide as the terminal. Pi may ask for more, as for what is later put into a narrower panel, and ends itself
 * when a line is wider than the terminal.
 */
export const withinTerminal = (width: number): number => Math.min(width, process.stdout.columns || width);

/** truncateToWidth measures the text between two escapes on its own, so its result is too wide where a combining mark follows an escape. */
export function cutToWidth(line: string, width: number, ellipsis?: string): string {
	let cut = truncateToWidth(line, width, ellipsis);
	for (let room = width, over; room > 0 && (over = visibleWidth(cut) - width) > 0;) {
		// A character that was counted as one column has two.
		room -= Math.ceil(over / 2);
		cut = truncateToWidth(line, room, ellipsis);
	}
	return cut;
}

export function clampLineWidth(line: string, width: number): string {
	if (width <= 0) return "";
	const room = withinTerminal(width);
	return visibleWidth(line) > room ? cutToWidth(line, room) : line;
}

export function isTerminalImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

/** How many parameters follow a 38, 48 or 58: `2;r;g;b` or `5;n`. */
const colorLength = (mode: string | undefined): number => mode === "2" ? 4 : mode === "5" ? 2 : 0;

/** The text without one kind of color: `extended` and its parameters, and the `dropped` codes. */
const withoutSgr = (text: string, extended: 38 | 48, dropped: (code: number) => boolean): string =>
	text.replace(/\x1b\[([0-9;]*)m/g, (_, codes: string) => {
		const params = codes.split(";");
		const kept: string[] = [];
		for (let i = 0; i < params.length; i++) {
			const code = Number(params[i]), from = i;
			// The parameters of the other color may look like codes of this one.
			if (code === 38 || code === 48 || code === 58) i += colorLength(params[i + 1]);
			if (code !== extended && !dropped(code)) kept.push(...params.slice(from, i + 1));
		}
		return kept.length === 0 ? "" : `\x1b[${kept.join(";")}m`;
	});

export const stripForegroundAnsi = (text: string): string =>
	withoutSgr(text, 38, (code) => (code >= 30 && code <= 37) || code === 39 || (code >= 90 && code <= 97));

export const stripBackgroundAnsi = (text: string): string =>
	withoutSgr(text, 48, (code) => (code >= 40 && code <= 47) || code === 49 || (code >= 100 && code <= 107));

export function normalizeLeadingCheckGlyph(line: string): string {
	return line.replace(/^((?:\x1b\[[0-9;]*m|[ \t]|[├└│─])*)[✓✔]((?:\x1b\[[0-9;]*m)*)(?=\s)/, "$1●$2");
}

function endsBackground(codes: string): boolean {
	const params = codes.split(";");
	let ends = false;
	for (let i = 0; i < params.length; i++) {
		const code = Number.parseInt(params[i] || "0", 10);
		if (code === 0 || code === 49) ends = true;
		else if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107)) ends = false;
		// Not for `48:2:…`, which has its color in one parameter.
		if (["38", "48", "58"].includes(params[i])) i += colorLength(params[i + 1]);
	}
	return ends;
}

/** Sets the background again after each escape in the text that ends it. */
export const onBackground = (text: string, background: string): string =>
	text.replace(/\x1b\[([0-9;:]*)m/g, (sequence, codes: string) => endsBackground(codes) ? sequence + background : sequence);

const OUTER_BACKGROUND_RE = /^\x1b\[(?:4[0-7]|10[0-7]|48;5;\d+|48;2;\d+;\d+;\d+)m/;

/** Pi puts the background of its panel once around a whole line. This sets it again wherever the text inside ends it. */
export function keepPanel(line: string): string {
	const panel = OUTER_BACKGROUND_RE.exec(line)?.[0];
	return panel && line.endsWith(TRANSPARENT_BG) ? panel + onBackground(line.slice(panel.length, -TRANSPARENT_BG.length), panel) + TRANSPARENT_BG : line;
}

export function stripOuterBackgroundAnsi(line: string): string {
	return line
		.replace(/^\x1b\[(?:49|4[0-7]|10[0-7]|48;5;\d+|48;2;\d+;\d+;\d+)m/, "")
		.replace(/\x1b\[49m$/, "");
}

/** The empty lines before an image belong to it. */
export function splitRenderedImageBlock(lines: string[]): { textLines: string[]; imageLines: string[] } {
	let start = lines.findIndex(isTerminalImageLine);
	if (start === -1) return { textLines: lines, imageLines: [] };
	while (start > 0 && isBlankLine(lines[start - 1])) start--;
	return { textLines: lines.slice(0, start), imageLines: lines.slice(start) };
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
	if (rightWidth >= safeWidth) return cutToWidth(right, safeWidth, "");
	const leftBudget = Math.max(0, safeWidth - rightWidth - 2);
	const clippedLeft = leftBudget > 0 ? cutToWidth(left, leftBudget, "…") : "";
	const gap = Math.max(1, safeWidth - visibleWidth(clippedLeft) - rightWidth);
	return `${clippedLeft}${" ".repeat(gap)}${right}`;
}

export function trimOldestEntries(map: Map<string, unknown>, limit: number): void {
	while (map.size > limit) map.delete(map.keys().next().value!);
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

// The extension Magic Context puts §N§ before the text of an answer that streams, and before the output of tools, and
// needs to find it there again. So it is left out where the text is drawn, and nowhere else.
const MAGIC_CONTEXT_TAG_LINE_PREFIX = /(^|\r?\n)[ \t]*(?:§\d+§[ \t]*)+/g;

export function stripTransientMagicContextTags(text: string): string {
	// The output of a running command may be long, and is drawn again for every blink.
	return text.includes("§") ? text.replace(MAGIC_CONTEXT_TAG_LINE_PREFIX, "$1") : text;
}

/** For answers and thinking, where a model that copies the tags may put them anywhere. Tool rows keep those inside a line: `ctx_reduce` names them. */
export function stripAllMagicContextTags(text: string): string {
	return text.includes("§") ? stripTransientMagicContextTags(text).replace(/§\d+§[ \t]*/g, "") : text;
}

/** The result without these tags, or the same object if it has none. */
export function sanitizeToolResultForDisplay(result: any): any {
	if (!Array.isArray(result?.content)) return result;
	const content = result.content.map((block: any) => {
		if (typeof block?.text !== "string") return block;
		const text = stripTransientMagicContextTags(block.text);
		return text === block.text ? block : { ...block, text };
	});
	return content.some((block: any, i: number) => block !== result.content[i]) ? { ...result, content } : result;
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

export function trimAnsiRight(text: string): string {
	let trimmed = text;
	while (true) {
		const next = trimmed.replace(/[ \t]+((?:\x1b\[[0-9;]*m)*)$/g, "$1");
		if (next === trimmed) return trimmed;
		trimmed = next;
	}
}

/** Pi's file tools also take a `file://` address. One that is no path here stays as it is. */
export function localPath(filePath: string): string {
	if (!filePath.startsWith("file://")) return filePath;
	try {
		const path = fileURLToPath(filePath);
		return /[\x00-\x1f\x7f-\x9f]/.test(path) ? filePath : path;
	} catch {
		return filePath;
	}
}

export function shortPath(cwd: string, given: string): string {
	const filePath = localPath(given);
	if (!filePath || filePath.startsWith("file://")) return filePath;
	const rel = relative(cwd, resolve(cwd, filePath));
	if (!rel.startsWith("..") && !rel.startsWith("/")) return rel || ".";
	const home = process.env.HOME ?? "";
	return home && (filePath === home || filePath.startsWith(`${home}/`)) ? `~${filePath.slice(home.length)}` : filePath;
}

/** `shortPath` that ToolText turns into a link to the file, where the terminal opens links. */
export function linkedPath(cwd: string, given: string): string {
	const filePath = localPath(given), name = shortPath(cwd, filePath);
	// A line break would leave the link open. Whether an @ belongs to the name depends on pi and on what files there are.
	if (!name || /^(?:@|file:\/\/)/.test(filePath) || /[\x00-\x1f\x7f-\x9f]/.test(name)) return name;
	return `${MARK_PREFIX}l${pathToFileURL(resolve(cwd, expandHome(filePath))).href}\x07${name}${MARK_PREFIX}l\x07`;
}

export const drawLinks = (text: string, open: boolean): string =>
	text.includes(MARK_PREFIX) ? text.replace(LINK_RE, (_, url, name) => open ? hyperlink(name, url) : name) : text;

export function padToWidth(line: string, width: number): string {
	if (!(width >= 1)) return "";
	const room = withinTerminal(Math.floor(width)), size = visibleWidth(line);
	if (size <= room) return line + " ".repeat(room - size);
	const clipped = cutToWidth(line, room);
	return clipped + " ".repeat(Math.max(0, room - visibleWidth(clipped)));
}

/** The channels of the 6×6×6 cube in the 256 colors. */
const CUBE_VALUES = [0, 95, 135, 175, 215, 255];

function xterm256ToRgb(index: number): { r: number; g: number; b: number } | null {
	if (!Number.isInteger(index) || index < 0 || index > 255) return null;
	if (index < 16) {
		// The terminal decides about these. Mostly they are close to this.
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
	const direct = /\x1b\[[34]8;2;(\d+);(\d+);(\d+)m/.exec(ansi);
	if (direct) return { r: Number(direct[1]), g: Number(direct[2]), b: Number(direct[3]) };
	const indexed = /\x1b\[[34]8;5;(\d+)m/.exec(ansi);
	return indexed ? xterm256ToRgb(Number(indexed[1])) : null;
}
