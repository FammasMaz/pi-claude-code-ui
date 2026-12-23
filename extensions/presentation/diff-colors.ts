import * as Diff from "diff";
import type { BundledLanguage, GrammarState, HighlighterGeneric, ThemedToken } from "shiki";

import type { ParsedDiff } from "../diff/lines";
import { outsideSession } from "../session/scope";
import { diffThemeName, palette, recordShikiThemeType } from "./palette";
import { rgbFgAnsi } from "./theme-colors";

// What the colors of a diff are. When they are worked out, and how long they are kept, is up to diff-color-queue.

const BLOCK_LINES = 20;
/** Of a longer line only the start is colored: a row shows no more, and a minified file takes seconds. */
const BLOCK_CHARS = 2000;
/** Word edits before two lines count as unrelated: some 2 ms. */
const MAX_WORD_EDITS = 200;
const WORD_DIFF_MIN_SIM = 0.15;

// A row shows at most 8 times 210 columns of a line.
const MAX_LINE_CHARS = 4000;
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;

/** The start of a line. A character of two halves stays whole: colors end where the text does. */
const startOf = (line: string, most: number): string =>
	line.length <= most ? line : line.slice(0, /[\ud800-\udbff]/.test(line[most - 1]) ? most - 1 : most);

/**
 * A line of a file as it may be written to the terminal, tabs aside: a carriage return or an escape sequence would move
 * the cursor or change colors.
 */
function printable(line: string, most = MAX_LINE_CHARS): string {
	return startOf(line, most).replace(/\r$/, "").replace(CONTROL, (char) => char < " " ? String.fromCharCode(0x2400 + char.charCodeAt(0)) : "␡");
}

/** Drawn as two characters. Pi takes the Thai and Lao vowels apart when it writes a row, and that can make it wider. */
const DRAWN_AS_TWO: Record<string, string> = { "\t": "  ", "\u0e33": "\u0e4d\u0e32", "\u0eb3": "\u0ecd\u0eb2" };
const TWOS = Object.keys(DRAWN_AS_TWO);

/** The line as it is drawn. The colors count its characters. */
export const displayed = (line: string, most?: number): string => printable(line, most).replace(/[\t\u0e33\u0eb3]/g, (char) => DRAWN_AS_TWO[char]);
const displayedLength = (text: string): number => {
	let length = text.length;
	for (const char of TWOS) for (let at = text.indexOf(char); at !== -1; at = text.indexOf(char, at + 1)) length++;
	return length;
};

export interface TokenStyle {
	on: string;
	/** What ends bold, italic and the like. A color ends with the next one. */
	off: string;
	bold: boolean;
}

/** The colors of a line: style i applies up to character ends[i]. */
export interface Spans {
	ends: number[];
	styles: TokenStyle[];
}

export type Ranges = Array<[number, number]>;

/** What a drawing needs: the first lines of both sides, and pairs of lines to compare word by word. */
export interface Shown {
	old: number;
	now: number;
	pairs: Array<[old: number, now: number]>;
}

/** A drawing, and how far its colors are. */
export interface Task {
	readonly shown: Shown;
	/** Pairs of lines already looked at. */
	compared: number;
}

/** "loading": waits for the language. */
type Progress = "done" | "loading" | "late";

type Highlighter = HighlighterGeneric<BundledLanguage, any>;
type Theme = ReturnType<typeof palette>["DIFF_THEME"];

const FONT_STYLES = [[2, "\x1b[1m", "\x1b[22m"], [1, "\x1b[3m", "\x1b[23m"], [4, "\x1b[4m", "\x1b[24m"], [8, "\x1b[9m", "\x1b[29m"]] as const;
/** Underlined or struck out: to be seen on blanks too. */
const LINED = 4 | 8;

const FALLBACK_THEME = "github-dark";
/** Names in the settings that Shiki has no theme for. */
const unknownThemes = new Set<string>();
const themeName = (theme: Theme): string => typeof theme === "string" && unknownThemes.has(theme) ? FALLBACK_THEME : diffThemeName(theme);

/** How a palette colors tokens, until its theme changes. */
class Scheme {
	readonly key: string;
	/** Two sessions may show the same diff in different colors. */
	readonly colorings = new WeakMap<ParsedDiff, DiffColoring>();
	readonly theme: Theme;
	private readonly colors: ReturnType<typeof palette>;
	private readonly styles = new Map<string, TokenStyle>();
	constructor(key: string, colors: ReturnType<typeof palette>) {
		this.key = key;
		this.colors = colors;
		this.theme = colors.DIFF_THEME;
	}

	get isCurrent(): boolean {
		return schemes.get(this.colors) === this;
	}

	style(highlighter: Highlighter, { color = "", fontStyle = 0 }: ThemedToken): TokenStyle {
		const key = `${color}${fontStyle}`;
		let style = this.styles.get(key);
		if (!style) {
			const { fg, type } = highlighter.getTheme(themeName(this.theme));
			if (typeof this.theme === "string" && (type === "light" || type === "dark")) recordShikiThemeType(this.theme, type);
			const fonts = fontStyle > 0 ? FONT_STYLES.filter(([bit]) => fontStyle & bit) : [];
			style = {
				on: this.foreground(color || fg, type === "light") + fonts.map(([, on]) => on).join(""),
				off: fonts.map(([, , off]) => off).join(""),
				bold: (fontStyle & 2) > 0 && fontStyle > 0,
			};
			this.styles.set(key, style);
		}
		return style;
	}

	private foreground(hex: string, light: boolean): string {
		const digits = hex.length < 6 ? [...hex.slice(1)].map((digit) => digit + digit).join("") : hex.slice(1);
		const [r, g, b, alpha = 255] = (digits.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16));
		const blend = (value: number) => Math.round(light ? 255 + (value - 255) * alpha / 255 : value * alpha / 255);
		const color = { r: blend(r), g: blend(g), b: blend(b) };
		// Themes generated from pi already meet pi's contrast rules for this background; only bundled themes need their
		// too-dark / too-light colors muted.
		if (typeof this.theme === "string") {
			const luminance = 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
			if (this.colors.onLightBg ? luminance >= 140 : luminance < 72) return this.colors.FG_SAFE_MUTED;
		}
		return rgbFgAnsi(this.colors.theme!, color);
	}
}

const schemes = new WeakMap<object, Scheme>();
function currentScheme(): Scheme {
	const colors = palette();
	const key = `${diffThemeName(colors.DIFF_THEME)}\0${colors.epoch}`;
	let scheme = schemes.get(colors);
	if (scheme?.key !== key) schemes.set(colors, scheme = new Scheme(key, colors));
	return scheme;
}

const highlighters = new Map<string, Highlighter | "loading" | "failed">();
/** These leave it to us to load the languages inside of them. */
const EMBEDDING: ReadonlySet<BundledLanguage> = new Set(["markdown", "svelte", "vue"]);
let guessEmbeddedLanguages: typeof import("shiki")["guessEmbeddedLanguages"];

/**
 * The highlighter once it knows the language and the theme. Loading them takes some 60 ms, once per process, and is
 * left out if nobody is there to hear that they are `loaded`.
 */
function highlighterFor(language: BundledLanguage, theme: Theme, loaded: (() => void) | undefined): Highlighter | "loading" | "failed" | undefined {
	const key = `${diffThemeName(theme)}\0${language}`;
	const known = highlighters.get(key);
	if (known || !loaded) return known;
	highlighters.set(key, "loading");
	outsideSession(() => import("shiki")
		.then((shiki) => {
			({ guessEmbeddedLanguages } = shiki);
			const isUnknown = typeof theme === "string" && !Object.hasOwn(shiki.bundledThemes, theme);
			if (isUnknown) unknownThemes.add(theme);
			return shiki.getSingletonHighlighter({ themes: [isUnknown ? FALLBACK_THEME : theme as any], langs: [language] });
		})
		.then((highlighter) => highlighters.set(key, highlighter as Highlighter), () => highlighters.set(key, "failed"))
		.then(loaded));
	return "loading";
}

/** The next diff tries again: the package may have been in the middle of an update. */
export function forgetFailures(): void {
	for (const [key, state] of highlighters) if (state === "failed") highlighters.delete(key);
}

const sameState = (a: GrammarState | undefined, b: GrammarState | undefined): boolean =>
	a === b || (!!a && !!b && !!a.getInternalStack()?.equals(b.getInternalStack()!));

/** One side of a diff and as much of it as is colored. */
class Side {
	readonly lines: string[] = [];
	spans: Spans[] = [];
	private state?: GrammarState;
	/** Neighbouring lines that are all changed or all unchanged. `twin`: where unchanged ones start on the other side. */
	private readonly runs: Array<{ start: number; end: number; twin?: number }> = [];
	private run = 0;
	/** Unchanged lines colored in one go, by the first of them. */
	private readonly blocks = new Map<number, { end: number; before?: GrammarState; after?: GrammarState }>();

	add(line: string, twin?: number): void {
		const last = this.runs[this.runs.length - 1], at = this.lines.push(line);
		if (last && twin === (last.twin === undefined ? undefined : last.twin + last.end - last.start)) last.end = at;
		else this.runs.push({ start: at - 1, end: at, twin });
	}

	restart(): void {
		this.spans = [];
		this.state = undefined;
		this.run = 0;
		this.blocks.clear();
	}

	/** Colors some more lines, but none after the first `wanted`. */
	color(language: BundledLanguage, scheme: Scheme, highlighter: Highlighter, wanted: number, other?: Side): void {
		const from = this.spans.length;
		while (this.runs[this.run].end <= from) this.run++;
		const { start, end, twin } = this.runs[this.run];
		const known = other && twin !== undefined ? other.blocks.get(twin + from - start) : undefined;
		if (known) {
			// Unchanged lines mostly look the same on both sides, unless a change before them opened a comment or the like.
			const first = twin! + from - start, count = known.end - first;
			if (from + count <= wanted && sameState(known.before, this.state)) {
				for (let i = 0; i < count; i++) this.spans.push(other!.spans[first + i]);
				this.state = known.after;
				return;
			}
		}
		const before = this.state;
		const limit = Math.min(end, wanted);
		const block: string[] = [];
		for (let chars = 0; from + block.length < limit && block.length < BLOCK_LINES;) {
			const line = printable(this.lines[from + block.length]);
			if (line.length > BLOCK_CHARS) {
				if (block.length) break;
				// The state inside a line is not one the next line can start from.
				this.spans.push(this.tokenize(startOf(line, BLOCK_CHARS), language, scheme, highlighter)[0]);
				return;
			}
			chars += line.length;
			if (block.length && chars > BLOCK_CHARS) break;
			block.push(line);
		}
		this.spans.push(...this.tokenize(block.join("\n"), language, scheme, highlighter, true));
		if (!other && twin !== undefined) this.blocks.set(from, { end: this.spans.length, before, after: this.state });
	}

	private tokenize(code: string, language: BundledLanguage, scheme: Scheme, highlighter: Highlighter, advance = false): Spans[] {
		const tokens = highlighter.codeToTokensBase(code, { lang: language, theme: themeName(scheme.theme), grammarState: this.state });
		if (advance) this.state = highlighter.getLastGrammarState(tokens) as GrammarState | undefined;
		return tokens.map((line) => {
			const ends: number[] = [], styles: TokenStyle[] = [];
			const until = (at: number, style: TokenStyle) => {
				const last = styles.length - 1;
				if (styles[last] === style) ends[last] = at;
				else {
					ends.push(at);
					styles.push(style);
				}
			};
			let at = 0, blank: ThemedToken | undefined;
			for (const token of line) {
				// Below 0 it is not set.
				const start = at, lined = (Math.max(0, token.fontStyle ?? 0) & LINED) !== 0;
				at += displayedLength(token.content);
				// Blanks take the style of what follows, unless either shows a line.
				if (!lined && !/\S/.test(token.content)) {
					blank = token;
					continue;
				}
				if (lined && blank) until(start, scheme.style(highlighter, blank));
				blank = undefined;
				until(at, scheme.style(highlighter, token));
			}
			// There are thousands of these, and an array that grew has room for more. A copy has not.
			return { ends: ends.slice(), styles: styles.slice() };
		});
	}
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Changed words with only blanks between them become one, and none begins or ends inside of an emoji. */
function wholeRanges(text: string, ranges: Ranges): Ranges {
	const segments = /^[\x20-\x7e]*$/.test(text) ? undefined : GRAPHEMES.segment(text);
	const whole: Ranges = [];
	for (let [start, end] of ranges) {
		if (segments) {
			start = segments.containing(start)!.index;
			const last = segments.containing(end - 1)!;
			end = last.index + last.segment.length;
		}
		const before = whole[whole.length - 1];
		if (before && !/\S/.test(text.slice(before[1], start))) before[1] = Math.max(before[1], end);
		else whole.push([start, end]);
	}
	return whole.slice();
}

/** The words that differ between two lines, or null when most of them do. */
function changedWords(before: string, after: string): { old: Ranges; now: Ranges } | null {
	const a = displayed(before), b = displayed(after);
	// Unlike diffWords, this one tells for every blank whose it is.
	const parts = Diff.diffWordsWithSpace(a, b, { maxEditLength: MAX_WORD_EDITS });
	if (!parts) return null;
	const old: Ranges = [], now: Ranges = [];
	let oldAt = 0, newAt = 0, same = 0;
	for (const { value, added, removed } of parts) {
		if (removed) old.push([oldAt, oldAt + value.length]);
		else if (added) now.push([newAt, newAt + value.length]);
		else same += value.trim().length;
		if (!added) oldAt += value.length;
		if (!removed) newAt += value.length;
	}
	return same >= WORD_DIFF_MIN_SIM * Math.max(a.trim().length, b.trim().length) ? { old: wholeRanges(a, old), now: wholeRanges(b, now) } : null;
}

/** The colors of a diff, whatever the width, layout and number of lines shown. They grow as more of it is shown. */
export class DiffColoring {
	private readonly scheme: Scheme;
	readonly old = new Side();
	readonly now = new Side();
	/** By old line. */
	readonly words = new Map<number, ReturnType<typeof changedWords>>();
	readonly diff: ParsedDiff;
	/** For the queue, which counts it without keeping it. */
	readonly ref = new WeakRef(this);
	private language?: BundledLanguage;
	private embedded?: BundledLanguage[];
	private grammar?: object;

	constructor(diff: ParsedDiff, language: BundledLanguage | undefined, scheme: Scheme) {
		this.diff = diff;
		this.language = language;
		this.scheme = scheme;
		for (const { type, content } of diff.lines) {
			const a = this.old.lines.length, b = this.now.lines.length;
			if (type === "ctx" || type === "del") this.old.add(content, type === "ctx" ? b : undefined);
			if (type === "ctx" || type === "add") this.now.add(content, type === "ctx" ? a : undefined);
		}
	}

	/** Whether these are still the colors to draw the diff with. */
	get isCurrent(): boolean {
		return this.scheme.isCurrent;
	}

	/** The next drawing starts over. */
	drop(): void {
		this.scheme.colorings.delete(this.diff);
	}

	/** In lines, more or less. */
	get size(): number {
		return this.old.spans.length + this.now.spans.length + this.words.size;
	}

	/**
	 * Works until done or out of time. Never throws: outside of a drawing that would end Pi, and without colors a diff is
	 * still readable.
	 */
	work(task: Task, until: number, loaded?: () => void): Progress {
		try {
			return this.proceed(task, until, loaded);
		} catch {
			this.language = undefined;
			return "done";
		}
	}

	private proceed(task: Task, until: number, loaded: (() => void) | undefined): Progress {
		const { old, now, words, scheme } = this, { shown } = task;
		while (task.compared < shown.pairs.length) {
			const [a, b] = shown.pairs[task.compared];
			if (!words.has(a)) {
				if (performance.now() >= until) return "late";
				words.set(a, changedWords(old.lines[a], now.lines[b]));
			}
			task.compared++;
		}
		const isMissing = () => old.spans.length < shown.old || now.spans.length < shown.now;
		if (!this.language || !isMissing()) return "done";
		const highlighter = highlighterFor(this.language, scheme.theme, loaded);
		if (highlighter === "loading") return "loading";
		if (typeof highlighter !== "object") {
			if (highlighter === "failed") this.language = undefined;
			return "done";
		}
		// Shiki does not see a language that has a blank before it, as in "``` python".
		this.embedded ??= EMBEDDING.has(this.language)
			? guessEmbeddedLanguages(this.diff.lines.map(({ content }) => content).join("\n").replace(/(```|~~~)[ \t]+/g, "$1"), this.language, highlighter) as BundledLanguage[] : [];
		if (this.embedded.map((language) => highlighterFor(language, scheme.theme, loaded)).includes("loading")) return "loading";
		// Loading a language replaces the grammars that may embed it, and what is known of a text ends with its grammar.
		const grammar = highlighter.getLanguage(this.language);
		if (this.grammar && this.grammar !== grammar) {
			old.restart();
			now.restart();
		}
		this.grammar = grammar;
		while (isMissing()) {
			if (performance.now() >= until) return "late";
			if (old.spans.length < shown.old) old.color(this.language, scheme, highlighter, shown.old);
			else now.color(this.language, scheme, highlighter, shown.now, old);
		}
		return "done";
	}
}

/** The colors of a diff in the current theme, as far as they are worked out. */
export function coloringOf(diff: ParsedDiff, language: BundledLanguage | undefined): DiffColoring {
	const scheme = currentScheme();
	let coloring = scheme.colorings.get(diff);
	if (!coloring) scheme.colorings.set(diff, coloring = new DiffColoring(diff, language, scheme));
	return coloring;
}
