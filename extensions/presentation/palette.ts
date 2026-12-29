import type { Theme } from "@earendil-works/pi-coding-agent";
import type { BundledTheme } from "shiki";

import { TRANSPARENT_BG, TRANSPARENT_RESET } from "./ansi";
import {
	blendForContrast, mixRgb, rgbBgAnsi, rgbFgAnsi, rgbToHex, shikiThemeFromPiTheme, terminalDefaultColors, themeFingerprint,
	themeTokenRgb, type Rgb, type ShikiThemeRegistration,
} from "./theme-colors";
import { configs, currentConfig, type SessionConfig } from "../session/config";
import { backgroundMode, readSettings } from "../session/scope";

const PI_GLOBAL_THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

export function renderTheme(): Theme {
	return palette().theme ?? (globalThis as any)[PI_GLOBAL_THEME_KEY];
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
type DiffField = typeof DIFF_BACKGROUNDS[DiffBackground] | typeof DIFF_FOREGROUNDS[DiffForeground];

const DIFF_PRESETS: Record<string, Record<DiffBackground | DiffForeground, string>> = {
	default: {
		bgAdd: "#162620",
		bgDel: "#2d1919",
		bgAddHighlight: "#234b32",
		bgDelHighlight: "#502323",
		bgGutterAdd: "#12201a",
		bgGutterDel: "#261616",
		bgEmpty: "#121212",
		fgAdd: "#64b478",
		fgDel: "#c86464",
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
		fgAdd: "#64b478",
		fgDel: "#c86464",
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
		fgAdd: "#64b478",
		fgDel: "#c86464",
		fgDim: "#606060",
		fgLnum: "#787878",
		fgRule: "#404040",
		fgStripe: "#303030",
		fgSafeMuted: "#9da5ae",
	},
};

/** The escape for a color in the settings, or "" for what is none. `layer`: 38 for text, 48 for a background. */
function hexToAnsi(layer: 38 | 48, hex = ""): string {
	const digits = /^#([0-9a-fA-F]{6})$/.exec(hex)?.[1];
	return digits ? `\x1b[${layer};2;${digits.match(/../g)!.map((pair) => Number.parseInt(pair, 16)).join(";")}m` : "";
}

export function safeFgAnsi(theme: any, key: string): string | null {
	try {
		const ansi = theme?.getFgAnsi?.(key);
		return typeof ansi === "string" && ansi.length > 0 ? ansi : null;
	} catch {
		return null;
	}
}

// Rows can move between views. A fresh revision must never match another
// view's cached row, including across independently loaded extension copies.
function nextVisualEpoch(): number {
	const state = configs();
	return state.visualEpoch = (state.visualEpoch ?? 0) + 1;
}

/** Without a theme, or for what `themeAdaptive: false` keeps the same in every theme. */
const DEFAULTS = {
	BORDER_COLOR: "\x1b[38;5;238m",
	WORKED_LINE_FG: "\x1b[38;2;140;140;140m",
	CODE_BLOCK_LANG_FG: "\x1b[38;2;95;95;95m",
	TOOL_STATUS_SUCCESS: "\x1b[32m",
	TOOL_STATUS_ERROR: "\x1b[31m",
	TOOL_STATUS_PENDING: "\x1b[90m",
	FG_ADD: "\x1b[38;2;110;210;130m",
	FG_DEL: "\x1b[38;2;225;110;110m",
	FG_DIM: "\x1b[38;2;80;80;80m",
	FG_LNUM: "\x1b[38;2;100;100;100m",
	FG_RULE: "\x1b[38;2;50;50;50m",
	FG_STRIPE: "\x1b[38;2;40;40;40m",
	FG_SAFE_MUTED: "\x1b[38;2;139;148;158m",
	BG_ADD: "\x1b[48;2;49;75;62m",
	BG_DEL: "\x1b[48;2;56;43;51m",
	BG_ADD_W: "\x1b[48;2;62;109;79m",
	BG_DEL_W: "\x1b[48;2;83;52;62m",
	BG_GUTTER_ADD: "\x1b[48;2;42;59;54m",
	BG_GUTTER_DEL: "\x1b[48;2;48;40;48m",
	BG_EMPTY: TRANSPARENT_BG,
	BG_BASE: TRANSPARENT_BG,
	D_RST: TRANSPARENT_RESET,
};
/** Behind a diff with dark rows in a light theme. */
const DARK_CARD = "\x1b[48;2;32;35;42m";

interface RenderPalette extends Record<keyof typeof DEFAULTS, string> {}
class RenderPalette {
	theme: Theme | null = null;
	/** Changes with every color that a drawing keeps. */
	epoch = nextVisualEpoch();
	fingerprint?: string;
	DIFF_THEME!: BundledTheme | ShikiThemeRegistration;
	onLightBg!: boolean;
	hasPreset!: boolean;
	/** Set one by one in the settings, or by the preset. */
	explicit!: Partial<Record<DiffField, string>>;

	constructor() {
		takeSettings(this);
	}

	get DIVIDER(): string {
		return `${this.FG_RULE}│${this.D_RST}`;
	}
}

const PALETTE = Symbol.for("pi-claude-code-ui:palette:v2");
let unboundPalette: RenderPalette | undefined;

export function resetUnboundPalette(): void {
	unboundPalette = undefined;
}

export function palette(): RenderPalette {
	const config = currentConfig() as (SessionConfig & { [PALETTE]?: RenderPalette }) | undefined;
	if (!config) return unboundPalette ??= new RenderPalette();
	return config[PALETTE] ??= new RenderPalette();
}

export function themeAdaptiveEnabled(): boolean {
	return readSettings().themeAdaptive !== false;
}

// Marks are drawn at a fixed contrast against the terminal background: the background blended toward
// the terminal's text color until it reaches 2:1 for connectors (rgb 72 on a #161616 terminal) and
// 5.1:1 for outlines (rgb ~136). That keeps connectors faint but visible on dark, light, and tinted
// themes alike, with nothing to configure.
type ChromeKind = "branch" | "outline";
const CHROME_CONTRAST: Record<ChromeKind, number> = { branch: 2.0, outline: 5.1 };
// Without a theme: the same contrasts on a dark terminal.
const CHROME_DEFAULT: Record<ChromeKind, string> = { branch: "\x1b[38;2;72;72;72m", outline: "\x1b[38;2;136;136;136m" };

// Connectors resolve their color on every rendered row, so keep the solved blends.
const chromeAnsiCache = new Map<string, string>();

/** Chrome color for `kind` on the current terminal background. */
export function chromeAnsi(theme: Theme | null | undefined, kind: ChromeKind): string {
	if (!theme) return CHROME_DEFAULT[kind];
	const { background, foreground } = terminalDefaultColors(theme);
	const key = `${kind}|${rgbToHex(background)}|${rgbToHex(foreground)}|${theme.getColorMode()}`;
	let ansi = chromeAnsiCache.get(key);
	if (!ansi) {
		if (chromeAnsiCache.size > 32) chromeAnsiCache.clear();
		ansi = rgbFgAnsi(theme, blendForContrast(background, foreground, CHROME_CONTRAST[kind]));
		chromeAnsiCache.set(key, ansi);
	}
	return ansi;
}

/** ├ └ │ color for the current terminal background. */
export function currentToolBranchAnsi(theme?: Theme): string {
	return chromeAnsi(theme ?? palette().theme, "branch");
}

export function diffThemeName(theme: BundledTheme | ShikiThemeRegistration): string {
	return typeof theme === "string" ? theme : theme.name;
}

// Diff row tints: how far each background moves from the surface toward the theme's diff color.
// Light themes need less, because the same share of a mid-tone color reads stronger on white.
const DIFF_TINT = {
	dark: { line: { add: 0.2, del: 0.17 }, word: { add: 0.36, del: 0.32 }, gutter: { add: 0.12, del: 0.1 } },
	light: { line: { add: 0.16, del: 0.13 }, word: { add: 0.3, del: 0.26 }, gutter: { add: 0.1, del: 0.08 } },
} as const;

/** The color a diff row is drawn on: the terminal background, or pi's tool panel in `default` tool style. */
const diffSurfaceRgb = (theme: Theme): Rgb =>
	backgroundMode() === "default" ? themeTokenRgb(theme, "toolSuccessBg") : terminalDefaultColors(theme).background;

/** Text in the theme's own colors for a diff, on backgrounds that tint what is behind the row toward them. */
function deriveDiffColors(colors: RenderPalette, theme: Theme): void {
	const add = themeTokenRgb(theme, "toolDiffAdded"), del = themeTokenRgb(theme, "toolDiffRemoved");
	const surface = diffSurfaceRgb(theme), tint = DIFF_TINT[theme.appearance];
	const bg = (color: Rgb, amount: number) => rgbBgAnsi(theme, mixRgb(surface, color, amount));
	colors.FG_ADD = rgbFgAnsi(theme, add);
	colors.FG_DEL = rgbFgAnsi(theme, del);
	colors.BG_ADD = bg(add, tint.line.add);
	colors.BG_DEL = bg(del, tint.line.del);
	colors.BG_ADD_W = bg(add, tint.word.add);
	colors.BG_DEL_W = bg(del, tint.word.del);
	colors.BG_GUTTER_ADD = bg(add, tint.gutter.add);
	colors.BG_GUTTER_DEL = bg(del, tint.gutter.del);
	colors.FG_DIM = colors.FG_LNUM = colors.FG_SAFE_MUTED = theme.getFgAnsi("muted");
	colors.FG_RULE = colors.FG_STRIPE = colors.BORDER_COLOR;
}

/** Takes the colors from Pi's theme if they are not the ones it had. Call it before anything that depends on `epoch`. */
export function applyThemePaletteIfNeeded(theme: Theme | undefined): void {
	if (!theme) return;
	const colors = palette(), fingerprint = themeFingerprint(theme);
	colors.theme = theme;
	if (colors.fingerprint === fingerprint) return;
	colors.fingerprint = fingerprint;
	colors.epoch = nextVisualEpoch();
	// These follow the background of the terminal, also with `themeAdaptive` off.
	colors.BORDER_COLOR = colors.WORKED_LINE_FG = colors.CODE_BLOCK_LANG_FG = chromeAnsi(theme, "outline");
	if (!themeAdaptiveEnabled()) {
		colors.onLightBg = !colors.hasPreset && theme.appearance === "light" && isLightDiffTheme(colors.DIFF_THEME);
		if (colors.onLightBg) deriveDiffColors(colors, theme);
		else Object.assign(colors, DEFAULTS);
		colors.BORDER_COLOR = colors.WORKED_LINE_FG = colors.CODE_BLOCK_LANG_FG = chromeAnsi(theme, "outline");
		Object.assign(colors, colors.explicit);
		return;
	}

	colors.TOOL_STATUS_SUCCESS = theme.getFgAnsi("success");
	colors.TOOL_STATUS_ERROR = theme.getFgAnsi("error");
	colors.TOOL_STATUS_PENDING = theme.getFgAnsi("dim");
	colors.onLightBg = !colors.hasPreset && theme.appearance === "light";
	deriveDiffColors(colors, theme);
	Object.assign(colors, colors.explicit);
	if (!diffCodeTheme()) colors.DIFF_THEME = shikiThemeFromPiTheme(theme);
}

/** Takes the colors anew from the settings, and then from Pi's theme. */
export function resetPalette(theme: Theme | undefined): void {
	takeSettings(palette());
	applyThemePaletteIfNeeded(theme);
}

function diffPreset(): (typeof DIFF_PRESETS)[string] | undefined {
	const { diffTheme = "" } = readSettings();
	return Object.hasOwn(DIFF_PRESETS, diffTheme) ? DIFF_PRESETS[diffTheme] : undefined;
}

/** The Shiki theme for diffs from the settings, the environment or the preset. Without one, that of Pi's theme is used. */
function diffCodeTheme(): BundledTheme | undefined {
	const { diffTheme, diffColors } = readSettings(), preset = diffPreset();
	const named = diffColors?.shikiTheme || (preset ? "" : diffTheme) || process.env.DIFF_THEME;
	return (named || (preset ? "github-dark" : undefined)) as BundledTheme | undefined;
}

function takeSettings(colors: RenderPalette): void {
	const { diffColors } = readSettings(), preset = diffPreset();
	colors.fingerprint = undefined;
	colors.hasPreset = !!preset;
	colors.onLightBg = false;
	colors.explicit = {};
	for (const [layer, fields] of [[48, DIFF_BACKGROUNDS], [38, DIFF_FOREGROUNDS]] as const) {
		for (const [key, field] of Object.entries(fields) as [DiffBackground | DiffForeground, DiffField][]) {
			const ansi = hexToAnsi(layer, diffColors?.[key]) || hexToAnsi(layer, preset?.[key]);
			if (ansi) colors.explicit[field] = ansi;
		}
	}
	Object.assign(colors, DEFAULTS, colors.explicit);
	colors.DIFF_THEME = diffCodeTheme() ?? "github-dark";
}

const LIGHT_SHIKI_THEME_RE = /(?:^|[-_])(?:light|lighter|latte|dawn|day|lotus|ochin|paper|snow|daylight|bright)(?:$|[-_])/i;
const shikiThemeTypes = new Map<string, "light" | "dark">();

export function recordShikiThemeType(name: string, type: "light" | "dark"): void {
	shikiThemeTypes.set(name, type);
}

export function isLightDiffTheme(theme: BundledTheme | ShikiThemeRegistration): boolean {
	if (typeof theme !== "string") return theme.type === "light";
	const known = shikiThemeTypes.get(theme);
	if (known) return known === "light";
	return LIGHT_SHIKI_THEME_RE.test(theme);
}

/** The background behind a whole diff when a light theme has dark diff rows: the code is light then, on unchanged lines too. */
export function diffCard(): string {
	const { onLightBg, theme, explicit } = palette();
	if (onLightBg || theme?.appearance !== "light") return "";
	return explicit.BG_EMPTY ?? DARK_CARD;
}
