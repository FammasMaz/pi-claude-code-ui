import type { BundledTheme } from "shiki";

import { parseAnsiRgb, TRANSPARENT_BG, TRANSPARENT_RESET } from "./ansi";
import {
	blendForContrast, mixRgb, rgbBgAnsi, rgbFgAnsi, rgbToHex, shikiThemeFromPiTheme, type Rgb,
	terminalDefaultColors, themeAppearance, themeTokenRgb, type ShikiThemeRegistration,
} from "./theme-colors";
import { configs, type SessionConfig } from "../session/config";
import { backgroundMode, readSettings } from "../session/scope";

const PI_GLOBAL_THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

export function renderTheme(): unknown {
	return palette().theme ?? (globalThis as any)[PI_GLOBAL_THEME_KEY];
}

interface DiffPreset extends Partial<Record<DiffBackground | DiffForeground, string>> {
	shikiTheme?: string;
}

const DIFF_BACKGROUNDS = {
	bgAdd: "BG_ADD", bgDel: "BG_DEL", bgAddHighlight: "BG_ADD_W", bgDelHighlight: "BG_DEL_W",
	bgGutterAdd: "BG_GUTTER_ADD", bgGutterDel: "BG_GUTTER_DEL", bgEmpty: "BG_EMPTY",
} as const;
const DIFF_FOREGROUNDS = {
	fgAdd: "FG_ADD", fgDel: "FG_DEL", fgDim: "FG_DIM", fgLnum: "FG_LNUM",
	fgRule: "FG_RULE", fgStripe: "FG_STRIPE", fgSafeMuted: "FG_SAFE_MUTED",
} as const;
type DiffBackground = keyof typeof DIFF_BACKGROUNDS;
type DiffForeground = keyof typeof DIFF_FOREGROUNDS;
const keysOf = <K extends string>(record: Record<K, unknown>) => Object.keys(record) as K[];

interface DiffUserConfig {
	diffTheme?: string;
	diffColors?: Record<string, string>;
}

const DIFF_PRESETS: Record<string, DiffPreset> = {
	default: {
		bgAdd: "#162620",
		bgDel: "#2d1919",
		bgAddHighlight: "#234b32",
		bgDelHighlight: "#502323",
		bgGutterAdd: "#12201a",
		bgGutterDel: "#261616",
		bgEmpty: "#121212",
		fgDim: "#505050",
		fgLnum: "#646464",
		fgRule: "#323232",
		fgStripe: "#282828",
		fgSafeMuted: "#8b949e",
	},
	midnight: {
		bgAdd: "#0d1a12",
		bgDel: "#1a0d0d",
		bgAddHighlight: "#1a3825",
		bgDelHighlight: "#381a1a",
		bgGutterAdd: "#091208",
		bgGutterDel: "#120908",
		bgEmpty: "#080808",
		fgDim: "#404040",
		fgLnum: "#505050",
		fgRule: "#282828",
		fgStripe: "#1e1e1e",
		fgSafeMuted: "#8b949e",
	},
	neon: {
		bgAdd: "#1a3320",
		bgDel: "#331a16",
		bgAddHighlight: "#2d5c3a",
		bgDelHighlight: "#5c2d2d",
		bgGutterAdd: "#142818",
		bgGutterDel: "#28120e",
		bgEmpty: "#141414",
		fgDim: "#606060",
		fgLnum: "#787878",
		fgRule: "#404040",
		fgStripe: "#303030",
		fgSafeMuted: "#9da5ae",
	},
};

function loadDiffConfig(): DiffUserConfig {
	const settings = readSettings();
	return { diffTheme: settings.diffTheme, diffColors: settings.diffColors };
}

function hexToBgAnsi(hex: string): string {
	if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return "";
	const r = Number.parseInt(hex.slice(1, 3), 16);
	const g = Number.parseInt(hex.slice(3, 5), 16);
	const b = Number.parseInt(hex.slice(5, 7), 16);
	return `\x1b[48;2;${r};${g};${b}m`;
}

function hexToFgAnsi(hex: string): string {
	if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return "";
	const r = Number.parseInt(hex.slice(1, 3), 16);
	const g = Number.parseInt(hex.slice(3, 5), 16);
	const b = Number.parseInt(hex.slice(5, 7), 16);
	return `\x1b[38;2;${r};${g};${b}m`;
}

// ---------------------------------------------------------------------------
// Theme palette extraction — pull RGB from the active pi theme so our
// hardcoded greys and accent colors track the user's selected theme.
//
// `theme.getFgAnsi(name)` / `theme.getBgAnsi(name)` return raw ANSI escapes
// (either truecolor or 256color depending on the terminal). We parse those
// back into RGB so we can mix tints for diff backgrounds.
// ---------------------------------------------------------------------------

export function safeFgAnsi(theme: any, key: string): string | null {
	try {
		const ansi = theme?.getFgAnsi?.(key);
		return typeof ansi === "string" && ansi.length > 0 ? ansi : null;
	} catch {
		return null;
	}
}

export function safeBgAnsi(theme: any, key: string): string | null {
	try {
		const ansi = theme?.getBgAnsi?.(key);
		return typeof ansi === "string" && ansi.length > 0 ? ansi : null;
	} catch {
		return null;
	}
}

function themeFgRgb(theme: any, key: string): Rgb | null {
	const ansi = safeFgAnsi(theme, key);
	return ansi ? parseAnsiRgb(ansi) : null;
}

function themeBgRgb(theme: any, key: string): Rgb | null {
	const ansi = safeBgAnsi(theme, key);
	return ansi ? parseAnsiRgb(ansi) : null;
}

// Rows can move between views. A fresh revision must never match another
// view's cached row, including across independently loaded extension copies.
function nextVisualEpoch(): number {
	const state = configs();
	return state.visualEpoch = (state.visualEpoch ?? 0) + 1;
}

class RenderPalette {
	BORDER_COLOR = _claudeStyleDefaults.BORDER_COLOR;
	CODE_BLOCK_LANG_FG = _claudeStyleDefaults.CODE_BLOCK_LANG_FG;
	TOOL_STATUS_SUCCESS = _claudeStyleDefaults.TOOL_STATUS_SUCCESS;
	TOOL_STATUS_ERROR = _claudeStyleDefaults.TOOL_STATUS_ERROR;
	TOOL_STATUS_PENDING = _claudeStyleDefaults.TOOL_STATUS_PENDING;
	WORKED_LINE_FG = _claudeStyleDefaults.WORKED_LINE_FG;
	cachedTheme: unknown = null;
	name: string | null = null;
	fingerprint: string | null = null;
	theme: unknown = null;
	DIFF_THEME: BundledTheme | ShikiThemeRegistration = (process.env.DIFF_THEME as BundledTheme | undefined) ?? "github-dark";
	onLightBg = false;
	D_RST = "\x1b[0m";
	BG_ADD = "\x1b[49m";
	BG_DEL = "\x1b[49m";
	BG_ADD_W = "\x1b[49m";
	BG_DEL_W = "\x1b[49m";
	BG_GUTTER_ADD = "\x1b[49m";
	BG_GUTTER_DEL = "\x1b[49m";
	BG_EMPTY = "\x1b[49m";
	BG_BASE = "\x1b[49m";
	FG_ADD = _claudeStyleDefaults.FG_ADD;
	FG_DEL = _claudeStyleDefaults.FG_DEL;
	FG_DIM = _claudeStyleDefaults.FG_DIM;
	FG_LNUM = _claudeStyleDefaults.FG_LNUM;
	FG_RULE = _claudeStyleDefaults.FG_RULE;
	epoch = nextVisualEpoch();
	TOOL_RULE = _claudeStyleDefaults.TOOL_RULE;
	FG_SAFE_MUTED = _claudeStyleDefaults.FG_SAFE_MUTED;
	FG_STRIPE = _claudeStyleDefaults.FG_STRIPE;
	DIVIDER = `${this.FG_RULE}│${this.D_RST}`;
	DEFAULT_DIFF_COLORS: DiffColors = { fgAdd: this.FG_ADD, fgDel: this.FG_DEL, fgCtx: this.FG_DIM };
	autoDerivePending = true;
	hasExplicitBgConfig = false;
	explicitFgFields = new Set<DiffForeground>();

	constructor() {
		applyDiffPalette(this);
	}
}

const PALETTE = Symbol.for("pi-claude-code-ui:palette:v1");
let unboundPalette: RenderPalette | undefined;

export function resetUnboundPalette(): void {
	unboundPalette = undefined;
}

export function palette(): RenderPalette {
	const config = configs().scope.getStore()?.config as (SessionConfig & { [PALETTE]?: RenderPalette }) | undefined;
	if (!config) return unboundPalette ??= new RenderPalette();
	return config[PALETTE] ??= new RenderPalette();
}

export function currentThemePaletteFingerprint(): string | undefined {
	const { theme } = palette();
	return theme ? themePaletteFingerprint(theme) : undefined;
}

/** Resolved-color fingerprint so palette re-derives when the active theme file changes under the same name/object. */
export function themePaletteFingerprint(theme: any): string {
	const keys = ["success", "error", "borderMuted", "accent", "muted", "toolDiffAdded", "toolDiffRemoved", "syntaxKeyword", "syntaxString"] as const;
	// Tokens set to "" follow the terminal's default colors, which can change under the same theme.
	const defaults = terminalDefaultColors(theme);
	const terminal = defaults ? `${rgbToHex(defaults.background)}${rgbToHex(defaults.foreground)}` : "";
	return [...keys.map((k) => safeFgAnsi(theme, k) ?? ""), themeAppearance(theme) ?? "", terminal].join("\u001f");
}

export function invalidateThemePaletteCache(): void {
	const colors = palette();
	colors.cachedTheme = null;
	colors.name = null;
	colors.fingerprint = null;
}

export function themeAdaptiveEnabled(): boolean {
	const settings = readSettings();
	return settings.themeAdaptive !== false;
}

// marks drawn at a fixed contrast against the terminal background: the background blended toward
// the terminal's text color until it reaches 2:1 for connectors (rgb 72 on a #161616 terminal) and
// 5.1:1 for outlines (rgb ~136). That keeps connectors faint but visible on dark, light, and tinted
// themes alike, with nothing to configure. When pi does not report the terminal's colors (pi < 1.4),
// the same contrasts are taken against plain black or white, per the theme's appearance.
type ChromeKind = "branch" | "outline";
const CHROME_CONTRAST: Record<ChromeKind, number> = { branch: 2.0, outline: 5.1 };
const DARK_FALLBACK_GRAY: Record<ChromeKind, number> = { branch: 72, outline: 136 };
const WHITE_RGB = { r: 255, g: 255, b: 255 };
const BLACK_RGB = { r: 0, g: 0, b: 0 };

function toolBranchRgbAnsi(gray: number): string {
	const g = Math.max(0, Math.min(255, Math.round(gray)));
	return `\x1b[38;2;${g};${g};${g}m`;
}

// Connectors resolve their color on every rendered row, so keep the solved blends.
const _chromeAnsiCache = new Map<string, string>();

/** Chrome color for `kind` on the current terminal background. */
export function chromeAnsi(theme: any, kind: ChromeKind): string {
	const defaults = theme ? terminalDefaultColors(theme) : null;
	const light = !defaults && !!theme && isLightThemeBackground(theme);
	const mode = typeof theme?.getColorMode === "function" ? theme.getColorMode() : "truecolor";
	const key = defaults
		? `${kind}|${rgbToHex(defaults.background)}|${rgbToHex(defaults.foreground)}|${mode}`
		: `${kind}|${light ? "light" : "dark"}|${mode}`;
	let ansi = _chromeAnsiCache.get(key);
	if (!ansi) {
		const contrast = CHROME_CONTRAST[kind];
		const gray = DARK_FALLBACK_GRAY[kind];
		const rgb = defaults
			? blendForContrast(defaults.background, defaults.foreground, contrast)
			: light
				? blendForContrast(WHITE_RGB, BLACK_RGB, contrast)
				: { r: gray, g: gray, b: gray };
		if (_chromeAnsiCache.size > 32) _chromeAnsiCache.clear();
		ansi = rgbFgAnsi(theme, rgb);
		_chromeAnsiCache.set(key, ansi);
	}
	return ansi;
}

export function toolBranchRenderCacheKey(): string {
	// The escape itself, not stripAnsi(TOOL_RULE) (which is always ""), so a new color is a new key.
	return palette().TOOL_RULE;
}

export function bumpToolBranchVisualEpoch(): void {
	palette().epoch = nextVisualEpoch();
}

/** ├ └ │ color for the current terminal background (resolved on every use, not a stale global). */
export function currentToolBranchAnsi(theme?: any): string {
	return chromeAnsi(theme ?? palette().theme, "branch");
}

/** User box, code fences, thinking/thought: the outline chrome color (stronger than connectors). */
function syncOutlineChromeFromBranch(theme?: any): void {
	const colors = palette();
	const outline = chromeAnsi(theme ?? colors.theme, "outline");
	const prevBorder = colors.BORDER_COLOR;
	colors.BORDER_COLOR = outline;
	colors.WORKED_LINE_FG = outline;
	colors.CODE_BLOCK_LANG_FG = outline;
	if (outline !== prevBorder) bumpToolBranchVisualEpoch();
}

function applyToolBranchColor(theme?: any): void {
	const colors = palette();
	if (theme) colors.theme = theme;
	const prev = colors.TOOL_RULE;
	colors.TOOL_RULE = currentToolBranchAnsi(theme);
	if (colors.TOOL_RULE !== prev) bumpToolBranchVisualEpoch();
	syncOutlineChromeFromBranch(theme);
}

export interface DiffColors {
	fgAdd: string;
	fgDel: string;
	fgCtx: string;
}

// pi-tool-display tint targets for diff palette derivation
const ADDITION_TINT_TARGET = { r: 84, g: 190, b: 118 };
const DELETION_TINT_TARGET = { r: 232, g: 95, b: 122 };
// Fallback panel bases when theme bg vars are unavailable
const FALLBACK_BASE_BG_DARK = { r: 32, g: 35, b: 42 };
const FALLBACK_BASE_BG_LIGHT = { r: 232, g: 233, b: 236 };

function isLightThemeBackground(theme: any): boolean {
	// pi >= 1.4 decides light/dark itself (from the terminal's colors for the system theme);
	// use the same answer so diffs, chrome, and pi's own UI never disagree.
	const appearance = themeAppearance(theme);
	if (appearance) return appearance === "light";
	const panel =
		themeBgRgb(theme, "toolSuccessBg") ||
		themeBgRgb(theme, "userMessageBg") ||
		themeBgRgb(theme, "selectedBg");
	if (panel) {
		const lum = 0.2126 * panel.r + 0.7152 * panel.g + 0.0722 * panel.b;
		return lum > 165;
	}
	const fg = themeFgRgb(theme, "text") || themeFgRgb(theme, "fg");
	if (fg) {
		const lum = 0.2126 * fg.r + 0.7152 * fg.g + 0.0722 * fg.b;
		return lum < 95;
	}
	return false;
}

export function syncDiffShikiTheme(theme: any): void {
	const colors = palette();
	if (process.env.DIFF_THEME) return;
	const config = loadDiffConfig();
	if (config.diffTheme || config.diffColors?.shikiTheme) return;
	colors.onLightBg = isLightThemeBackground(theme);
	// Highlight diffs with the theme's own syntax colors (the ones pi uses for Markdown code
	// blocks). GitHub's palette is the fallback for pi versions without concrete theme colors.
	const fromTheme = themeAdaptiveEnabled() ? shikiThemeFromPiTheme(theme) : null;
	const next = fromTheme ?? ((colors.onLightBg ? "github-light" : "github-dark") as BundledTheme);
	colors.DIFF_THEME = next;
}

export function diffThemeName(theme: BundledTheme | ShikiThemeRegistration): string {
	return typeof theme === "string" ? theme : theme.name;
}
const UNIVERSAL_DIFF_ADD_FG = { r: 110, g: 210, b: 130 };
const UNIVERSAL_DIFF_DEL_FG = { r: 225, g: 110, b: 110 };

function rgbToBgAnsi(c: { r: number; g: number; b: number }): string {
	return `\x1b[48;2;${Math.round(c.r)};${Math.round(c.g)};${Math.round(c.b)}m`;
}

// Diff row tints: how far each background moves from the surface toward the theme's diff color.
// Light themes need less, because the same share of a mid-tone color reads stronger on white.
const DIFF_TINT = {
	dark: { line: { add: 0.2, del: 0.17 }, word: { add: 0.36, del: 0.32 }, gutter: { add: 0.12, del: 0.1 } },
	light: { line: { add: 0.16, del: 0.13 }, word: { add: 0.3, del: 0.26 }, gutter: { add: 0.1, del: 0.08 } },
} as const;

/** The color a diff row is drawn on: the terminal background, or pi's tool panel in `default` tool style. */
function diffSurfaceRgb(theme: any): Rgb | null {
	if (backgroundMode() === "default") {
		const panel = themeTokenRgb(theme, "toolSuccessBg");
		if (panel) return panel;
	}
	return terminalDefaultColors(theme)?.background ?? null;
}

/**
 * Diff colors straight from the theme: text in `toolDiffAdded` / `toolDiffRemoved`, and
 * backgrounds that tint the row's real surface toward those same colors. Returns false on pi
 * versions without concrete theme colors.
 */
function deriveDiffPaletteFromThemeColors(theme: any): boolean {
	const colors = palette();
	const add = themeTokenRgb(theme, "toolDiffAdded");
	const del = themeTokenRgb(theme, "toolDiffRemoved");
	const surface = diffSurfaceRgb(theme);
	if (!add || !del || !surface) return false;
	const tint = DIFF_TINT[isLightThemeBackground(theme) ? "light" : "dark"];
	const bg = (color: Rgb, amount: number) => rgbBgAnsi(theme, mixRgb(surface, color, amount));
	colors.FG_ADD = rgbFgAnsi(theme, add);
	colors.FG_DEL = rgbFgAnsi(theme, del);
	colors.BG_ADD = bg(add, tint.line.add);
	colors.BG_DEL = bg(del, tint.line.del);
	colors.BG_ADD_W = bg(add, tint.word.add);
	colors.BG_DEL_W = bg(del, tint.word.del);
	colors.BG_GUTTER_ADD = bg(add, tint.gutter.add);
	colors.BG_GUTTER_DEL = bg(del, tint.gutter.del);
	return true;
}

export function autoDeriveBgFromTheme(theme: any): void {
	const colors = palette();
	// Diff palette derivation.
	//
	// `toolDiffAdded` / `toolDiffRemoved` from the active pi theme give us the
	// fg accents. On pi >= 1.4 the backgrounds tint the row's real surface toward
	// those colors (deriveDiffPaletteFromThemeColors). Older pi versions only
	// expose ANSI escapes, so the base is taken from `toolSuccessBg` and mixed
	// with fixed tint targets. Falls back to the universal dark palette when the
	// theme is unavailable or themeAdaptive=false.
	const useTheme = themeAdaptiveEnabled() && theme;
	const onLight = useTheme && isLightThemeBackground(theme);
	colors.onLightBg = !!onLight;
	if (useTheme && deriveDiffPaletteFromThemeColors(theme)) {
		colors.BG_EMPTY = TRANSPARENT_BG;
		colors.BG_BASE = TRANSPARENT_BG;
		colors.D_RST = TRANSPARENT_RESET;
		colors.DIVIDER = `${colors.FG_RULE}│${colors.D_RST}`;
		colors.DEFAULT_DIFF_COLORS = { fgAdd: colors.FG_ADD, fgDel: colors.FG_DEL, fgCtx: colors.FG_DIM };
		return;
	}
	const addFgRgb = (useTheme && themeFgRgb(theme, "toolDiffAdded")) || UNIVERSAL_DIFF_ADD_FG;
	const delFgRgb = (useTheme && themeFgRgb(theme, "toolDiffRemoved")) || UNIVERSAL_DIFF_DEL_FG;
	const base =
		(useTheme && themeBgRgb(theme, "toolSuccessBg")) ||
		(useTheme && themeBgRgb(theme, "userMessageBg")) ||
		(onLight ? FALLBACK_BASE_BG_LIGHT : FALLBACK_BASE_BG_DARK);

	const addTint = mixRgb(addFgRgb, ADDITION_TINT_TARGET, 0.35);
	const delTint = mixRgb(delFgRgb, DELETION_TINT_TARGET, 0.65);

	colors.FG_ADD = `\x1b[38;2;${Math.round(addFgRgb.r)};${Math.round(addFgRgb.g)};${Math.round(addFgRgb.b)}m`;
	colors.FG_DEL = `\x1b[38;2;${Math.round(delFgRgb.r)};${Math.round(delFgRgb.g)};${Math.round(delFgRgb.b)}m`;
	colors.BG_ADD = rgbToBgAnsi(mixRgb(base, addTint, 0.24));
	colors.BG_DEL = rgbToBgAnsi(mixRgb(base, delTint, 0.12));
	colors.BG_ADD_W = rgbToBgAnsi(mixRgb(base, addTint, 0.44));
	colors.BG_DEL_W = rgbToBgAnsi(mixRgb(base, delTint, 0.26));
	colors.BG_GUTTER_ADD = rgbToBgAnsi(mixRgb(base, addTint, 0.14));
	colors.BG_GUTTER_DEL = rgbToBgAnsi(mixRgb(base, delTint, 0.08));
	colors.BG_EMPTY = TRANSPARENT_BG;
	colors.BG_BASE = TRANSPARENT_BG;
	colors.D_RST = TRANSPARENT_RESET;
	colors.DIVIDER = `${colors.FG_RULE}│${colors.D_RST}`;
	colors.DEFAULT_DIFF_COLORS = { fgAdd: colors.FG_ADD, fgDel: colors.FG_DEL, fgCtx: colors.FG_DIM };
}

// Original Claude-Code-style palette captured at module-load so we can
// restore it when the user toggles themeAdaptive off at runtime.
const _claudeStyleDefaults = {
	BORDER_COLOR: "\x1b[38;5;238m",
	WORKED_LINE_FG: "\x1b[38;2;140;140;140m",
	CODE_BLOCK_LANG_FG: "\x1b[38;2;95;95;95m",
	TOOL_RULE: toolBranchRgbAnsi(DARK_FALLBACK_GRAY.branch),
	FG_DIM: "\x1b[38;2;80;80;80m",
	FG_LNUM: "\x1b[38;2;100;100;100m",
	FG_RULE: "\x1b[38;2;50;50;50m",
	FG_STRIPE: "\x1b[38;2;40;40;40m",
	FG_SAFE_MUTED: "\x1b[38;2;139;148;158m",
	FG_ADD: "\x1b[38;2;100;180;120m",
	FG_DEL: "\x1b[38;2;200;100;100m",
	TOOL_STATUS_SUCCESS: "\x1b[32m",
	TOOL_STATUS_ERROR: "\x1b[31m",
	TOOL_STATUS_PENDING: "\x1b[90m",
};

export function resetThemePalette(): void {
	const colors = palette();
	colors.BORDER_COLOR = _claudeStyleDefaults.BORDER_COLOR;
	colors.WORKED_LINE_FG = _claudeStyleDefaults.WORKED_LINE_FG;
	colors.CODE_BLOCK_LANG_FG = _claudeStyleDefaults.CODE_BLOCK_LANG_FG;
	applyToolBranchColor();
	colors.TOOL_STATUS_SUCCESS = _claudeStyleDefaults.TOOL_STATUS_SUCCESS;
	colors.TOOL_STATUS_ERROR = _claudeStyleDefaults.TOOL_STATUS_ERROR;
	colors.TOOL_STATUS_PENDING = _claudeStyleDefaults.TOOL_STATUS_PENDING;
	for (const key of keysOf(DIFF_FOREGROUNDS)) {
		const field = DIFF_FOREGROUNDS[key];
		if (!colors.explicitFgFields.has(key)) colors[field] = _claudeStyleDefaults[field];
	}
	colors.DIVIDER = `${colors.FG_RULE}│${colors.D_RST}`;
	colors.DEFAULT_DIFF_COLORS = { fgAdd: colors.FG_ADD, fgDel: colors.FG_DEL, fgCtx: colors.FG_DIM };
}

export function applyThemePaletteIfNeeded(theme: any): void {
	if (!theme) return;
	const colors = palette();
	colors.theme = theme;
	if (!themeAdaptiveEnabled()) {
		applyToolBranchColor(theme);
		return;
	}
	const themeName = typeof theme?.name === "string" ? theme.name : "";
	const fingerprint = themePaletteFingerprint(theme);
	if (
		colors.cachedTheme === theme &&
		colors.name === themeName &&
		colors.fingerprint === fingerprint
	) {
		applyToolBranchColor(theme);
		return;
	}
	const paletteChanged = colors.name !== themeName || colors.fingerprint !== fingerprint;
	if (paletteChanged) {
		bumpToolBranchVisualEpoch();
	}
	colors.cachedTheme = theme;
	colors.name = themeName;
	colors.fingerprint = fingerprint;

	const muted = safeFgAnsi(theme, "muted");
	const dim = safeFgAnsi(theme, "dim") ?? muted;

	// User box, code fences, thinking/thought text, and ├ └ │ all follow branch chrome.
	applyToolBranchColor(theme);

	// Grouped-tool status counts follow the same semantic theme colors as regular tool dots.
	colors.TOOL_STATUS_SUCCESS = safeFgAnsi(theme, "success") ?? colors.TOOL_STATUS_SUCCESS;
	colors.TOOL_STATUS_ERROR = safeFgAnsi(theme, "error") ?? colors.TOOL_STATUS_ERROR;
	const thinking = safeFgAnsi(theme, "thinkingText");
	colors.TOOL_STATUS_PENDING = dim ?? muted ?? thinking ?? colors.TOOL_STATUS_PENDING;

	// Diff support text colors. These are user-overridable via diffColors.* so
	// we only touch the ones not explicitly set.
	if (!colors.explicitFgFields.has("fgDim") && muted) colors.FG_DIM = muted;
	if (!colors.explicitFgFields.has("fgLnum") && muted) colors.FG_LNUM = muted;
	if (!colors.explicitFgFields.has("fgRule")) colors.FG_RULE = colors.BORDER_COLOR;
	if (!colors.explicitFgFields.has("fgStripe")) colors.FG_STRIPE = colors.BORDER_COLOR;
	if (!colors.explicitFgFields.has("fgSafeMuted") && muted) colors.FG_SAFE_MUTED = muted;

	colors.DIVIDER = `${colors.FG_RULE}│${colors.D_RST}`;

	// Re-trigger background derivation against the new theme unless the user
	// set explicit bg overrides via diffTheme/diffColors.
	if (!colors.hasExplicitBgConfig) {
		autoDeriveBgFromTheme(theme);
		colors.autoDerivePending = false;
	} else if (themeAdaptiveEnabled()) {
		colors.onLightBg = isLightThemeBackground(theme);
	}
	syncDiffShikiTheme(theme);
}

export function applyDiffPalette(colors = palette()): void {
	const config = loadDiffConfig();
	colors.hasExplicitBgConfig = false;
	const preset = config.diffTheme ? DIFF_PRESETS[config.diffTheme] : null;
	if (preset) colors.hasExplicitBgConfig = true;
	const overrides = config.diffColors ?? {};
	if (Object.keys(overrides).length > 0) colors.hasExplicitBgConfig = true;
	colors.explicitFgFields.clear();

	for (const key of keysOf(DIFF_BACKGROUNDS)) {
		const hex = overrides[key] ?? preset?.[key], ansi = hex && hexToBgAnsi(hex);
		if (ansi) colors[DIFF_BACKGROUNDS[key]] = ansi;
	}
	for (const key of keysOf(DIFF_FOREGROUNDS)) {
		const hex = overrides[key] ?? preset?.[key], ansi = hex && hexToFgAnsi(hex);
		if (!ansi) continue;
		colors[DIFF_FOREGROUNDS[key]] = ansi;
		colors.explicitFgFields.add(key);
	}

	const shiki = overrides.shikiTheme ?? (preset ? preset.shikiTheme : config.diffTheme);
	if (shiki) colors.DIFF_THEME = shiki as BundledTheme;

	colors.DIVIDER = `${colors.FG_RULE}│${colors.D_RST}`;
	colors.DEFAULT_DIFF_COLORS = { fgAdd: colors.FG_ADD, fgDel: colors.FG_DEL, fgCtx: colors.FG_DIM };
	// Only trigger auto-derive when the user did NOT supply an explicit
	// preset or per-color override; otherwise we would overwrite their config
	// with the hardcoded dark palette on first render.
	colors.autoDerivePending = !colors.hasExplicitBgConfig;
}

export function resolveDiffColors(theme?: any): DiffColors {
	const colors = palette();
	applyThemePaletteIfNeeded(theme);
	if (colors.autoDerivePending && theme?.getFgAnsi) {
		autoDeriveBgFromTheme(theme);
		colors.autoDerivePending = false;
	}
	return colors.DEFAULT_DIFF_COLORS;
}
