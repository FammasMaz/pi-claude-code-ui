import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { normalizeBashIntentMode } from "../bash-intent";
import { configs, sessionConfig, viewConfig, type SessionConfig } from "./config";
import { pluginSettings, type SettingsFile } from "../settings/settings";
import { readUserSettings, updateUserSettings } from "../settings/storage";
import { isMcpToolName } from "../shared/tool-names";

// Unbound legacy components have no session identity. Never infer it from cwd.
let userDefaults: SettingsFile = {};

export function resetUserDefaults(): void {
	userDefaults = pluginSettings(readUserSettings());
}

export function readSettings(): SettingsFile {
	return configs().scope.getStore()?.config.values ?? userDefaults;
}

export function withSettings<T>(ctx: ExtensionContext, run: () => T): T {
	const config = sessionConfig(ctx.sessionManager);
	return configs().scope.run(config && { config, view: false }, run);
}

// Node 22 ties the scope to every promise made in it. Modules, Pi's settings queue and
// the like keep theirs, so work that outlives the session must not start inside.
export const outsideSession = <T>(run: () => T): T => configs().scope.run(undefined, run);

// Legacy render helpers lack an explicit settings parameter. Scope only their
// call tree (including async diff work), never a process-wide current session.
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

export function applyPreference(ctx: ExtensionContext, patch: SettingsFile): void {
	Object.assign(userDefaults, patch);
	const config = configs().scope.getStore()?.config;
	if (!config) return;
	Object.assign(config.values, patch);
	if (ctx.hasUI && Object.keys(patch).some(key => config.projectKeys.has(key))) {
		ctx.ui.notify("Project settings override the saved user preference after /reload.", "warning");
	}
}

export async function saveSettings(ctx: ExtensionContext, patch: SettingsFile): Promise<boolean> {
	if (!await persistSettings(ctx, patch)) return false;
	applyPreference(ctx, patch);
	return true;
}

export async function persistSettings(ctx: ExtensionContext, patch: SettingsFile, expected?: SettingsFile): Promise<SettingsFile | undefined> {
	try {
		const previous = await outsideSession(() => updateUserSettings(patch, expected));
		return sessionConfig(ctx.sessionManager) === configs().scope.getStore()?.config ? previous : undefined;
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

export function previewLimit(): number {
	const value = readSettings().previewLines;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 8;
}

export function expandedPreviewLimit(): number {
	const settings = readSettings();
	const key = extraDetail() ? "extraExpandedPreviewMaxLines" : "expandedPreviewMaxLines";
	const value = settings[key];
	const fallback = extraDetail() ? 12000 : 4000;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function bashCollapsedLimit(): number {
	const value = readSettings().bashCollapsedLines;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 10;
}

export function bashOutputMode(): "opencode" | "summary" | "preview" {
	return getMode(readSettings().bashOutputMode, ["opencode", "summary", "preview"] as const, "opencode");
}

// Off by default: the header already names the command, and repeating a long script under
// it while it runs made the transcript busy. Ctrl+O still shows the whole command.
export function bashCommandPreviewLimit(): number {
	const value = readSettings().bashCommandPreviewLines;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

// Off by default: a running row is its header, blinking dot and line count, like pi-polish.
// `liveToolPreview: true` shows the latest output lines under it (and keeps bash's tail after).
export function liveToolPreviewEnabled(): boolean {
	return readSettings().liveToolPreview === true;
}

export function liveToolPreviewLimit(): number {
	const value = readSettings().liveToolPreviewLines;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 5;
}

export function diffCollapsedLimit(): number {
	const value = readSettings().diffCollapsedLines;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 24;
}

export function collapsedPreviewCount(expanded: boolean, fallback: number): number {
	return expanded ? expandedPreviewLimit() : fallback;
}

export function getMode<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export type OutputMode = "hidden" | "summary" | "count" | "preview";

/** What a finished row shows until it is opened. */
export function outputMode(name: string): OutputMode {
	const { readOutputMode, searchOutputMode, mcpOutputMode } = readSettings();
	if (name === "read") return getMode(readOutputMode, ["hidden", "summary", "preview"], "preview");
	if (name === "grep" || name === "find") return getMode(searchOutputMode, ["hidden", "count", "preview"], "count");
	return isMcpToolName(name) ? getMode(mcpOutputMode, ["hidden", "summary", "preview"], "preview") : "summary";
}

// Fixed when the tools are built. A command only saves the next one, so the session's value stays the active mode.
export const bashIntentMode = () => normalizeBashIntentMode(readSettings().bashIntent);
