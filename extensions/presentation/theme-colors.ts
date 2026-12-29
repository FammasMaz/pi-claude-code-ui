// What Pi's theme gives as concrete colors, and a Shiki theme built from them.

import type { Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, colorToRgb, foregroundAnsi, rgbColor } from "@earendil-works/pi-tui";

export type Rgb = { r: number; g: number; b: number };

export function rgbToHex({ r, g, b }: Rgb): string {
	const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
	return `#${h(r)}${h(g)}${h(b)}`;
}

/** Linear sRGB mix: `amount` 0 returns `a`, 1 returns `b`. */
export function mixRgb(a: Rgb, b: Rgb, amount: number): Rgb {
	return {
		r: a.r + (b.r - a.r) * amount,
		g: a.g + (b.g - a.g) * amount,
		b: a.b + (b.b - a.b) * amount,
	};
}

function relativeLuminance({ r, g, b }: Rgb): number {
	const lin = (c: number) => {
		const v = c / 255;
		return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio, 1-21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * The color between `background` and `foreground` that has `ratio` contrast
 * against the background, so chrome keeps the same visual weight on dark,
 * light, and low-contrast themes. Returns the foreground if it cannot reach it.
 */
export function blendForContrast(background: Rgb, foreground: Rgb, ratio: number): Rgb {
	if (contrastRatio(background, foreground) <= ratio) return foreground;
	let lo = 0;
	let hi = 1;
	for (let i = 0; i < 18; i++) {
		const mid = (lo + hi) / 2;
		if (contrastRatio(background, mixRgb(background, foreground, mid)) < ratio) lo = mid;
		else hi = mid;
	}
	return mixRgb(background, foreground, hi);
}

export const themeTokenRgb = (theme: Theme, token: keyof Theme["colors"]): Rgb => colorToRgb(theme.colors[token]);

interface Look { terminal: { background: Rgb; foreground: Rgb }; fingerprint: string }
// By `theme.colors`: Pi makes that object anew for another theme, and when the terminal reports other colors. A
// terminal that only reports light or dark leaves it, and what is drawn, as they were.
const looks = new WeakMap<object, Look>();

function lookOf(theme: Theme): Look {
	const { colors, appearance } = theme;
	let look = looks.get(colors);
	if (!look) {
		// Pi fills the tokens that are "" with the default colors of the terminal: there is no other public way to read
		// those. It takes the class of the theme at hand, whose module knows the terminal.
		const blank = (background: boolean): any => Object.fromEntries(Object.keys(colors).filter((token) => token.endsWith("Bg") === background).map((token) => [token, ""]));
		const probe: Theme = new (theme.constructor as any)(blank(false), blank(true), theme.getColorMode(), { appearance });
		const terminal = { background: themeTokenRgb(probe, "userMessageBg"), foreground: themeTokenRgb(probe, "text") };
		looks.set(colors, look = { terminal, fingerprint: JSON.stringify([appearance, theme.getColorMode(), terminal, colors]) });
	}
	return look;
}

/** The terminal's own background and text color, as it reported them or as Pi guesses them. */
export const terminalDefaultColors = (theme: Theme): Look["terminal"] => lookOf(theme).terminal;

/** Every color that a drawing can take from the theme or the terminal. */
export const themeFingerprint = (theme: Theme): string => lookOf(theme).fingerprint;

const toColor = ({ r, g, b }: Rgb) => rgbColor(Math.round(r), Math.round(g), Math.round(b));
export const rgbFgAnsi = (theme: Theme, color: Rgb): string => foregroundAnsi(toColor(color), theme.getColorMode());
export const rgbBgAnsi = (theme: Theme, color: Rgb): string => backgroundAnsi(toColor(color), theme.getColorMode());

// ---------------------------------------------------------------------------
// Shiki theme from the pi theme's syntax colors, so diff previews highlight
// code the same way pi highlights Markdown code blocks. The scope mapping
// mirrors pi's own highlight.js mapping (keyword, type, number, string,
// comment, function, variable, operator, punctuation).
// ---------------------------------------------------------------------------

export interface ShikiThemeRegistration {
	name: string;
	type: "dark" | "light";
	fg: string;
	bg: string;
	settings: Array<{ scope?: string[]; settings: { foreground?: string; background?: string; fontStyle?: string } }>;
}

const SHIKI_SCOPES: Array<[token: keyof Theme["colors"], scopes: string[], fontStyle?: string]> = [
	["syntaxComment", ["comment", "punctuation.definition.comment", "string.comment"]],
	["syntaxKeyword", [
		"keyword", "storage", "storage.type", "storage.modifier", "keyword.control",
		"variable.language", "entity.name.tag", "support.type.property-name.json",
	]],
	["syntaxOperator", ["keyword.operator", "keyword.operator.assignment", "keyword.operator.arithmetic", "keyword.operator.logical", "keyword.operator.comparison"]],
	["syntaxPunctuation", ["punctuation", "meta.brace", "meta.delimiter", "punctuation.definition.tag", "punctuation.separator", "punctuation.terminator"]],
	["syntaxString", ["string", "string.quoted", "string.template", "string.regexp"]],
	["syntaxNumber", ["constant.numeric", "constant.language", "constant.character", "constant.other", "support.constant"]],
	["syntaxFunction", ["entity.name.function", "support.function", "meta.function-call.generic", "variable.function"]],
	["syntaxType", [
		"entity.name.type", "entity.name.class", "entity.name.namespace", "entity.other.inherited-class",
		"support.type", "support.class", "storage.type.primitive", "storage.type.built-in",
	]],
	["syntaxVariable", ["variable.parameter", "entity.other.attribute-name", "meta.object-literal.key"]],
	["mdHeading", ["markup.heading", "entity.name.section"], "bold"],
	["mdLink", ["markup.underline.link", "string.other.link"]],
	["mdCode", ["markup.inline.raw", "markup.inline.raw.string", "markup.fenced_code", "markup.raw"]],
	["mdListBullet", ["punctuation.definition.list"]],
	["toolDiffAdded", ["markup.inserted"]],
	["toolDiffRemoved", ["markup.deleted"]],
];

let shikiCache: { key: string; theme: ShikiThemeRegistration } | null = null;

export function shikiThemeFromPiTheme(theme: Theme): ShikiThemeRegistration {
	const { appearance } = theme;
	const fg = rgbToHex(themeTokenRgb(theme, "text"));
	const bg = rgbToHex(terminalDefaultColors(theme).background);
	const colors = SHIKI_SCOPES.map(([token]) => rgbToHex(themeTokenRgb(theme, token)));
	const key = [appearance, fg, bg, ...colors].join("|");
	if (shikiCache?.key === key) return shikiCache.theme;

	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	const settings: ShikiThemeRegistration["settings"] = [{ settings: { foreground: fg, background: bg } }];
	SHIKI_SCOPES.forEach(([, scope, fontStyle], i) => {
		settings.push({ scope, settings: fontStyle ? { foreground: colors[i], fontStyle } : { foreground: colors[i] } });
	});
	settings.push({ scope: ["markup.bold"], settings: { fontStyle: "bold" } });
	settings.push({ scope: ["markup.italic"], settings: { fontStyle: "italic" } });

	const registration: ShikiThemeRegistration = {
		// Shiki caches themes by name, so the name changes with the colors.
		name: `pi-theme-${hash.toString(16).padStart(8, "0")}`,
		type: appearance,
		fg,
		bg,
		settings,
	};
	shikiCache = { key, theme: registration };
	return registration;
}
