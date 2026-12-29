import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { normalizeBashIntentMode } from "../bash-intent";
import { configs, currentConfig, sessionConfig, viewConfig, type SessionConfig } from "./config";
import { pluginSettings, type SettingsFile } from "../settings/settings";
import { readUserSettings, updateUserSettings } from "../settings/storage";
import { isMcpToolName } from "../shared/tool-names";

// For what is drawn without a session. Never take one from the working directory.
let userDefaults: SettingsFile = {};

export function resetUserDefaults(): void {
	userDefaults = pluginSettings(readUserSettings());
}

export function readSettings(): SettingsFile {
	return currentConfig()?.values ?? userDefaults;
}

export function withSettings<T>(ctx: ExtensionContext, run: () => T): T {
	const config = sessionConfig(ctx.sessionManager);
	return configs().scope.run(config && { config, view: false }, run);
}

// Node 22 ties the scope to every promise made in it. Modules, Pi's settings queue and
// the like keep theirs, so work that outlives the session must not start inside.
export const outsideSession = <T>(run: () => T): T => configs().scope.run(undefined, run);

// What draws takes settings and colors from here instead of from parameters. The scope covers only that call and the
// async work it starts: there is no current session for the whole process.
export function inView<T>(config: SessionConfig | undefined, run: () => T): T {
	const { scope } = configs();
	const current = scope.getStore();
	// A child built off-tree may inherit a render, but never a command or event.
	if (current?.view && (!config || current.config === config)) return run();
	if (!current && !config) return run();
	return scope.run(config && { config, view: config.view }, run);
}

export function scopedView<Args extends unknown[], Result>(method: (this: any, ...args: Args) => Result) {
	return function (this: any, ...args: Args): Result {
		return inView(viewConfig(this), () => method.apply(this, args));
	};
}

/** Pi hands out clicks in fullscreen mode only, and there not when its own setting leaves the mouse to the terminal. */
export function clicksReach(view: object | undefined): boolean {
	const tui = view as { mode?: string; mouseEnabled?: boolean } | undefined;
	return tui?.mode === "fullscreen" && tui.mouseEnabled !== false;
}

function currentView(): object | undefined {
	const view = configs().scope.getStore()?.view;
	return view ? view.deref() : undefined;
}

export const isClickable = (): boolean => clicksReach(currentView());
/** Links open by the terminal's own key and click. Where Pi takes the mouse it opens one on any click, instead of the row. */
export function terminalOpensLinks(): boolean {
	const view = currentView();
	return !!view && !clicksReach(view);
}
export const isFullscreen = (): boolean => (currentView() as { mode?: string } | undefined)?.mode === "fullscreen";

export const PROJECT_OVERRIDE_NOTE = "Project settings override the saved user preference after /reload.";

function normalizedSettingValue(key: string, value: unknown): unknown {
	if (key === "bashIntent") return normalizeBashIntentMode(value);
	if (key === "toolBackground") return value === "border" || value === "outlines" ? "outlines" : value === "default" ? "default" : "transparent";
	if (key === "spinnerVerbColor") return value || "borderAccent";
	if (key === "spinnerStatusColor") return value || "muted";
	return value;
}

/** Whether this project overrides any key in `patch` to a different effective value. */
export function projectOverrides(config: SessionConfig | undefined, patch: SettingsFile): boolean {
	if (!config) return false;
	for (const [key, value] of Object.entries(patch)) {
		if (!config.projectKeys.has(key)) continue;
		if (config.projectValues && Object.hasOwn(config.projectValues, key)) {
			const projectValue = (config.projectValues as Record<string, unknown>)[key];
			if (normalizedSettingValue(key, projectValue) === normalizedSettingValue(key, value)) continue;
		}
		return true;
	}
	return false;
}

export function applyPreference(patch: SettingsFile): boolean {
	Object.assign(userDefaults, patch);
	const config = currentConfig();
	if (!config) return false;
	const overridden = projectOverrides(config, patch);
	Object.assign(config.values, patch);
	return overridden;
}

export async function saveSettings(ctx: ExtensionContext, patch: SettingsFile): Promise<{ saved: boolean; overridden: boolean }> {
	if (!await persistSettings(ctx, patch)) return { saved: false, overridden: false };
	return { saved: true, overridden: applyPreference(patch) };
}

export async function persistSettings(ctx: ExtensionContext, patch: SettingsFile, expected?: SettingsFile): Promise<SettingsFile | undefined> {
	try {
		const previous = await outsideSession(() => updateUserSettings(patch, expected));
		return sessionConfig(ctx.sessionManager) === currentConfig() ? previous : undefined;
	} catch (error) {
		if (!ctx.hasUI) throw error;
		ctx.ui.notify(`Could not save settings: ${error instanceof Error ? error.message : error}`, "error");
		return undefined;
	}
}

export function backgroundMode(): "default" | "transparent" | "outlines" {
	const mode = readSettings().toolBackground;
	return mode === "border" || mode === "outlines" ? "outlines" : mode === "default" ? mode : "transparent";
}

export function toolGroupingEnabled(): boolean {
	return readSettings().groupToolCalls !== false;
}

export type ThinkingMode = "live" | "full" | "latest";
export const THINKING_MODES = ["live", "full", "latest"] as const;

export function getThinkingMode(): ThinkingMode {
	return getMode(readSettings().thinkingMode, THINKING_MODES, "live");
}

/** 0 when off. */
export function thinkingPreviewLines(): number {
	const value = readSettings().thinkingFoldPreviewLines;
	return Number.isInteger(value) && value! >= 1 && value! <= 20 ? value! : 0;
}

export function extraDetail(): boolean {
	return readSettings().extraToolOutputExpanded === true;
}

/** Settings files are written by hand: what is no number of lines counts as not set. */
const lineCount = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
/** Where 0 means the default too. */
const positiveLineCount = (value: unknown, fallback: number): number => value === 0 ? fallback : lineCount(value, fallback);

export const previewLimit = (): number => positiveLineCount(readSettings().previewLines, 8);

export function expandedPreviewLimit(): number {
	const settings = readSettings();
	return extraDetail() ? positiveLineCount(settings.extraExpandedPreviewMaxLines, 12_000) : positiveLineCount(settings.expandedPreviewMaxLines, 4_000);
}

export const bashCollapsedLimit = (): number => lineCount(readSettings().bashCollapsedLines, 10);

export function bashOutputMode(): "opencode" | "summary" | "preview" {
	return getMode(readSettings().bashOutputMode, ["opencode", "summary", "preview"] as const, "opencode");
}

// Off by default: the header already names the command, and repeating a long script under
// it while it runs made the transcript busy. Ctrl+O still shows the whole command.
export const bashCommandPreviewLimit = (): number => lineCount(readSettings().bashCommandPreviewLines, 0);

// Off by default: a running row is its header, blinking dot and line count.
// `liveToolPreview: true` shows the latest output lines under it (and keeps bash's tail after).
export function liveToolPreviewEnabled(): boolean {
	return readSettings().liveToolPreview === true;
}

export const liveToolPreviewLimit = (): number => lineCount(readSettings().liveToolPreviewLines, 5);

export const diffCollapsedLimit = (): number => positiveLineCount(readSettings().diffCollapsedLines, 24);

export function collapsedPreviewCount(expanded: boolean, fallback: number): number {
	return expanded ? expandedPreviewLimit() : fallback;
}

export function getMode<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export type OutputMode = "hidden" | "summary" | "count" | "preview";

/** What a finished row shows: only `preview` opens to the output, `hidden` shows nothing. */
export function outputMode(name: string): OutputMode {
	const { readOutputMode, searchOutputMode, mcpOutputMode } = readSettings();
	if (name === "read") return getMode(readOutputMode, ["hidden", "summary", "preview"], "preview");
	if (name === "grep" || name === "find" || name === "ls") return getMode(searchOutputMode, ["hidden", "count", "preview"], "preview");
	return isMcpToolName(name) ? getMode(mcpOutputMode, ["hidden", "summary", "preview"], "preview") : "preview";
}

// Fixed when the tools are built. A command only saves the next one, so the session's value stays the active mode.
export const bashIntentMode = () => normalizeBashIntentMode(readSettings().bashIntent);
