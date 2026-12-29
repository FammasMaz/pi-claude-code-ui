import { rawKeyHint, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";

import { BASH_INTENT_MODES, normalizeBashIntentMode } from "./bash-intent";
import { activeThemeName, SYSTEM_THEME_NAME } from "./host/terminal-theme";
import {
	onOff, setBashIntent, setExtraDetail, setGrouping, setLiveOutput, setTerminalTheme, setThemeAdaptive, setThinkingMode,
	setThinkingPreview, setToolStyle, type Notice,
} from "./preferences";
import { openDiffWindow } from "./presentation/diff-window";
import { chromeAnsi, safeFgAnsi, themeAdaptiveEnabled } from "./presentation/palette";
import { terminalThemeEnabled } from "./presentation/theme";
import { openSettingsPanel } from "./settings-panel";
import { currentConfig, sessionConfig } from "./session/config";
import type { SessionRuntime } from "./session/runtime";
import {
	backgroundMode, bashIntentMode, extraDetail, getThinkingMode, liveToolPreviewEnabled, outsideSession, PROJECT_OVERRIDE_NOTE,
	readSettings, saveSettings, THINKING_MODES, thinkingPreviewLines, toolGroupingEnabled, withSettings,
} from "./session/scope";
import { readUserSettings } from "./settings/storage";

type RuntimeOf = (ctx: ExtensionContext) => SessionRuntime | undefined;

export function registerCommands(pi: ExtensionAPI, runtimeOf: RuntimeOf): void {
	registerToolsCommand(pi, runtimeOf);
	registerThemeCommand(pi, runtimeOf);
	registerSpinnerCommand(pi);
}

function say(ctx: ExtensionContext, text: string, type?: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(text, type ?? "info");
}

function tell(ctx: ExtensionContext, notice: Notice | undefined): void {
	if (notice) say(ctx, notice.text, notice.type);
}

/** What may be typed next, and what each does. */
type Options = Record<string, string>;

/**
 * Pi puts the value in place of all that follows the command, so it repeats the words `before` the one being typed. Nothing
 * may be offered past the last word that has options: Enter would drop what was typed there.
 */
const complete = (options: Options, typed: string, before = "") => Object.entries(options)
	.filter(([name]) => name.startsWith(typed))
	.map(([name, description]) => ({ value: `${before}${name}`, label: name, description }));

/** What `on`, `off` and `toggle` make of a setting. Undefined for any other word. */
const switched = (word: string, current: boolean): boolean | undefined =>
	word === "on" ? true : word === "off" ? false : word === "toggle" ? !current : undefined;

// /cc-tools: how tool rows, thinking and bash labels look.

interface Subcommand {
	description: string;
	options?: Options;
	run(ctx: ExtensionContext, words: string[]): void | Promise<void>;
}

const toolStyle = (style: ReturnType<typeof backgroundMode>, description: string): Subcommand => ({
	description,
	run: async (ctx) => tell(ctx, await setToolStyle(ctx, style)),
});

function toolSwitch(name: string, title: string, description: string, isOn: () => boolean, set: typeof setGrouping): Subcommand {
	const words = ["on", "off", "toggle", "status"];
	return {
		description,
		options: Object.fromEntries(words.map((word) => [word, `${word} ${name}`])),
		async run(ctx, [word = "toggle"]) {
			if (word === "status") return say(ctx, `${title}: ${onOff(isOn())}`);
			const next = switched(word, isOn());
			if (next === undefined) return say(ctx, `Usage: /cc-tools ${name} ${words.join("|")}`, "error");
			tell(ctx, await set(ctx, next));
		},
	};
}

const isOneOf = <T extends string>(names: readonly T[], word: string): word is T => (names as readonly string[]).includes(word);

const thinking: Subcommand = {
	description: "Thinking display: live (default), full, or latest",
	options: {
		live: "Only the thinking in progress expands; finished thinking is a Thought for Xs row (default)",
		full: "Thinking always expanded, like stock pi",
		latest: "Like live, but only the latest message keeps its thinking; tool calls around earlier thinking merge",
		preview: "Lines shown while thinking streams: 1-20, or off (default) for all of it",
		status: "Show the current mode",
	},
	async run(ctx, [mode = "status", lines = "status"]) {
		const preview = `${thinkingPreviewLines() || "off"}`;
		if (mode === "status") {
			return say(ctx, `Thinking: ${getThinkingMode()} (live = only streaming thinking expands; full = always expanded; latest = only the latest message keeps its thinking) · preview: ${preview}`);
		}
		if (mode === "preview") {
			if (lines === "status") return say(ctx, `Thinking preview: ${preview}`);
			if (lines !== "off" && !/^([1-9]|1\d|20)$/.test(lines)) return say(ctx, "Usage: /cc-tools thinking preview <1-20>|off|status", "error");
			return tell(ctx, await setThinkingPreview(ctx, lines === "off" ? 0 : Number(lines)));
		}
		if (!isOneOf(THINKING_MODES, mode)) return say(ctx, `Usage: /cc-tools thinking ${THINKING_MODES.join("|")}|preview|status`, "error");
		tell(ctx, await setThinkingMode(ctx, mode));
	},
};

const intent: Subcommand = {
	description: "Purpose labels on bash rows: model (default), local, or off",
	options: {
		off: "No labels on bash rows",
		model: "The model writes a short purpose with each bash call (adds a field to the bash tool and a line to its instructions)",
		local: "Apple's on-device model writes the purpose on this Mac; nothing the model sees changes (macOS 26+, Apple silicon)",
		status: "Show the current mode",
	},
	async run(ctx, [mode = "status"]) {
		if (mode === "status") {
			const active = bashIntentMode(), saved = normalizeBashIntentMode(readUserSettings().bashIntent);
			const pending = sessionConfig(ctx.sessionManager)?.projectKeys.has("bashIntent") ? " Set by this project."
				: saved !== active ? ` Saved: ${saved}, applies after /reload.` : "";
			return say(ctx, `Bash labels: ${active} (off, model or local).${pending}`);
		}
		if (!isOneOf(BASH_INTENT_MODES, mode)) return say(ctx, `Usage: /cc-tools intent ${BASH_INTENT_MODES.join("|")}|status`, "error");
		tell(ctx, await setBashIntent(ctx, mode));
	},
};

const diff: Subcommand = {
	description: "Open the latest diff in full; the arrow keys go to earlier ones",
	run(ctx) {
		const config = currentConfig();
		if (!ctx.hasUI || (config && openDiffWindow(config))) return;
		say(ctx, ctx.mode === "tui" ? "No diffs in the transcript yet" : "/cc-tools diff needs pi's own terminal interface", "warning");
	},
};

const status: Subcommand = {
	description: "Show tool UI settings",
	run: (ctx) => say(ctx, [
		`Tool style: ${backgroundMode()}`,
		`Tool grouping: ${onOff(toolGroupingEnabled())}`,
		`Thinking: ${getThinkingMode()}`,
		`Thinking preview: ${thinkingPreviewLines() || "off"}`,
		`Bash labels: ${bashIntentMode()}`,
		`Live output: ${onOff(liveToolPreviewEnabled())}`,
		`Extra detail: ${onOff(extraDetail())} (${rawKeyHint("ctrl+shift+o", "toggle")})`,
	].join("\n")),
};

const TOOLS = new Map<string, Subcommand>(Object.entries({
	outlines: toolStyle("outlines", "Horizontal rules around each tool"),
	transparent: toolStyle("transparent", "No borders or backgrounds (default)"),
	default: toolStyle("default", "Pi built-in tool backgrounds"),
	group: toolSwitch("group", "Tool grouping", "Toggle grouped adjacent/concurrent tool rows", toolGroupingEnabled, setGrouping),
	detail: toolSwitch("detail", "Extra tool detail", "Toggle Ctrl+Shift+O extra-detail mode", extraDetail, setExtraDetail),
	live: toolSwitch("live", "Live output", "Show the latest output lines while a tool runs", liveToolPreviewEnabled, setLiveOutput),
	thinking, intent, diff, status,
}));
const TOOL_OPTIONS: Options = Object.fromEntries([...TOOLS].map(([name, { description }]) => [name, description]));
// An older name, not offered.
TOOLS.set("extra", TOOLS.get("detail")!);

function registerToolsCommand(pi: ExtensionAPI, runtimeOf: RuntimeOf): void {
	pi.registerShortcut("ctrl+shift+o", {
		description: "Toggle extra tool output detail",
		handler: (ctx) => withSettings(ctx, async () => tell(ctx, await setExtraDetail(ctx, !extraDetail()))),
	});
	pi.registerCommand("cc-tools", {
		description: "Tool display settings: style, grouped rows, thinking, bash labels, live output and extra detail",
		getArgumentCompletions(prefix) {
			const [name, word, more] = prefix.trimStart().split(/\s+/);
			if (more !== undefined) return [];
			return word === undefined ? complete(TOOL_OPTIONS, name) : complete(TOOLS.get(name)?.options ?? {}, word, `${name} `);
		},
		handler: (args, ctx) => withSettings(ctx, async () => {
			const [name, ...words] = args.trim().toLowerCase().split(/\s+/);
			const runtime = !name && ctx.mode === "tui" ? runtimeOf(ctx) : undefined;
			if (runtime) return outsideSession(() => openSettingsPanel(ctx, runtime));
			const subcommand = TOOLS.get(name || "status");
			if (!subcommand) return say(ctx, `Unknown option "${name}". Try /cc-tools status, /cc-tools thinking live, or /cc-tools group toggle.`, "error");
			await subcommand.run(ctx, words);
		}),
	});
}

/** A text in a color, for the previews. */
const sample = (color: string | null | undefined, text: string, otherwise = "(unchanged)"): string => color ? `${color}${text}\x1b[39m` : otherwise;

const spinnerColors = () => {
	const { spinnerVerbColor, spinnerStatusColor } = readSettings();
	return { verb: spinnerVerbColor || "borderAccent", status: spinnerStatusColor || "muted" };
};

// /cc-theme: whether the plugin's colors follow pi's theme, and pi's theme the terminal.

const THEME_OPTIONS: Options = {
	on: "Derive borders, branch rules, dim text and diff tints from the active pi theme (default)",
	off: "Keep the fixed Claude-style palette regardless of theme",
	toggle: "Flip between on and off",
	status: "Show the current setting and a preview of the derived colors",
	terminal: "Make pi's theme follow the terminal's colors (Ghostty, Rex, ...)",
};
const TERMINAL_OPTIONS: Options = {
	on: "Use pi's system theme, built from the terminal's palette, and re-read it on focus",
	off: "Go back to the theme you had before",
	toggle: "Flip between on and off",
	status: "Show whether pi follows the terminal's colors",
};

function showTheme(ctx: ExtensionContext, preview: boolean): void {
	if (!ctx.hasUI) return;
	const { theme } = ctx.ui;
	const lines = [
		`Theme adaptive: ${onOff(themeAdaptiveEnabled())} (theme "${theme?.name ?? "unknown"}")`,
		`terminal colors: ${onOff(terminalThemeEnabled())} (/cc-theme terminal on|off)`,
	];
	if (preview) lines.push(...themePreview(theme));
	say(ctx, lines.join("\n  "));
}

function themePreview(theme: Theme): string[] {
	const color = (key: string) => safeFgAnsi(theme, key), { verb, status } = spinnerColors();
	return [
		`outlines    : ${chromeAnsi(theme, "outline")}╭─ User ──\x1b[39m (user box, code fences)`,
		`connectors  : ${chromeAnsi(theme, "branch")}├ └ │\x1b[39m (faint, fixed contrast on the terminal background)`,
		`muted text  : ${sample(color("muted"), "example dim text")}`,
		`diff add    : ${sample(color("toolDiffAdded"), "+ added line")}`,
		`diff del    : ${sample(color("toolDiffRemoved"), "- removed line")}`,
		`spinner verb: ${sample(color(verb) ?? color("accent"), "Cooking…")} (key: ${verb})`,
		`spinner stat: ${sample(color(status) ?? color("muted"), "(thinking · ↓ 10 tokens · 2s)")} (key: ${status})`,
	];
}

function showTerminalTheme(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const on = terminalThemeEnabled(), name = activeThemeName(ctx.ui) ?? "unknown", previous = readUserSettings().terminalThemePrevious;
	const lines = [`Terminal colors: ${onOff(on)}${readSettings().terminalTheme === undefined ? " (default)" : ""} (pi theme "${name}")`];
	if (on && previous) lines.push(`/cc-theme terminal off restores "${previous}"`);
	if (on && name !== SYSTEM_THEME_NAME) lines.push("pi is not using the system theme right now; /cc-theme terminal on switches it back");
	say(ctx, lines.join("\n  "));
}

function registerThemeCommand(pi: ExtensionAPI, runtimeOf: RuntimeOf): void {
	const TERMINAL = "terminal ";
	const terminal = async (ctx: ExtensionContext, word: string) => {
		if (!word || word === "status") return showTerminalTheme(ctx);
		const next = switched(word, terminalThemeEnabled());
		if (next === undefined) return say(ctx, `Usage: /cc-theme terminal ${Object.keys(TERMINAL_OPTIONS).join("|")}`, "error");
		tell(ctx, await setTerminalTheme(ctx, runtimeOf(ctx), next));
	};
	pi.registerCommand("cc-theme", {
		description: "Follow the terminal's colors (terminal on|off), or toggle whether tool chrome / diff colors follow the pi theme",
		getArgumentCompletions: (prefix) =>
			prefix.startsWith(TERMINAL) ? complete(TERMINAL_OPTIONS, prefix.slice(TERMINAL.length), TERMINAL) : complete(THEME_OPTIONS, prefix),
		handler: (args, ctx) => withSettings(ctx, async () => {
			const word = args.trim().toLowerCase(), current = themeAdaptiveEnabled();
			if (`${word} `.startsWith(TERMINAL)) return terminal(ctx, word.slice(TERMINAL.length).trim());
			if (!word || word === "status") return showTheme(ctx, current && word === "status");
			const next = switched(word, current);
			if (next === undefined) return say(ctx, `Unknown option "${word}". Options: ${Object.keys(THEME_OPTIONS).join(", ")}`, "error");
			tell(ctx, await setThemeAdaptive(ctx, next));
		}),
	});
}

// /cc-spinner: which colors of the theme the spinner has.

const SPINNER_OPTIONS: Options = {
	verb: "Set the color key used for the spinner verb (e.g. 'Cooking…')",
	status: "Set the color key used for the spinner status suffix",
	reset: "Reset both verb and status to defaults (borderAccent, muted)",
	preview: "Preview every theme color key with its current sample",
};
const COLOR_KEYS = [
	"accent", "borderAccent", "success", "error", "warning",
	"muted", "dim", "text", "thinkingText",
	"toolTitle", "mdHeading", "mdCode", "mdLink", "mdListBullet",
	"bashMode",
	"thinkingLow", "thinkingMedium", "thinkingHigh", "thinkingXhigh",
	"syntaxKeyword", "syntaxFunction", "syntaxString", "syntaxType",
];
const SPINNER_SETTINGS = { verb: "spinnerVerbColor", status: "spinnerStatusColor" } as const;
const isSpinnerPart = (word: string): word is keyof typeof SPINNER_SETTINGS => Object.hasOwn(SPINNER_SETTINGS, word);

function previewSpinner(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const { theme } = ctx.ui, { verb, status } = spinnerColors();
	if (!theme) return say(ctx, `Spinner verb: ${verb}, status: ${status} (no theme)`);
	say(ctx, [
		`Current: verb=${verb}, status=${status}`,
		"",
		"Preview of common theme keys (pick one for verb or status):",
		...COLOR_KEYS.map((key) => `  ${key.padEnd(16)} ${sample(safeFgAnsi(theme, key), "Cooking…", "(unmapped)")} ${key === verb ? "(verb)" : key === status ? "(status)" : ""}`),
	].join("\n"));
}

function registerSpinnerCommand(pi: ExtensionAPI): void {
	pi.registerCommand("cc-spinner", {
		description: "Set the spinner verb or status theme color, or preview current values",
		getArgumentCompletions(prefix) {
			const [part, key, more] = prefix.trimStart().split(/\s+/);
			if (more !== undefined) return [];
			if (key === undefined) return complete(SPINNER_OPTIONS, part);
			if (!isSpinnerPart(part)) return [];
			return COLOR_KEYS.filter((name) => name.toLowerCase().startsWith(key.toLowerCase()))
				.map((name) => ({ value: `${part} ${name}`, label: name, description: `theme.fg("${name}", …)` }));
		},
		handler: (args, ctx) => withSettings(ctx, async () => {
			const [word, key] = args.trim().split(/\s+/), part = word.toLowerCase();
			if (!part || part === "preview") return previewSpinner(ctx);
			if (part === "reset") {
				const { saved, overridden } = await saveSettings(ctx, { spinnerVerbColor: undefined, spinnerStatusColor: undefined });
				if (!saved) return;
				const text = "Spinner colors reset to defaults (verb=borderAccent, status=muted)";
				return say(ctx, overridden ? `${text} (${PROJECT_OVERRIDE_NOTE})` : text, overridden ? "warning" : "info");
			}
			if (!isSpinnerPart(part)) return say(ctx, "Usage: /cc-spinner verb <key> | status <key> | reset | preview", "error");
			if (!key) return say(ctx, "Missing color key. Try /cc-spinner preview to see available keys.", "error");
			// A key that this theme does not have is saved too: another theme may.
			const color = ctx.hasUI && ctx.ui.theme ? safeFgAnsi(ctx.ui.theme, key) : null;
			const { saved, overridden } = await saveSettings(ctx, { [SPINNER_SETTINGS[part]]: key });
			if (!saved) return;
			const text = `Spinner ${part} → ${key} ${sample(color, "sample", "(key unmapped in current theme)")}`;
			say(ctx, overridden ? `${text} (${PROJECT_OVERRIDE_NOTE})` : text, overridden ? "warning" : "info");
		}),
	});
}
