import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { LocalIntents } from "../bash-intent";
import { pluginSettings, type SettingsFile } from "../settings/settings";
import type { EditPreview } from "../execution/edit-record";
import type { MessageTiming } from "./messages";
import type { ToolAnimation } from "./tool-animation";
import { readUserSettings } from "../settings/storage";

export interface SessionConfig {
	values: SettingsFile;
	trusted: boolean;
	projectKeys: Set<string>;
	projectValues?: SettingsFile;
	/** Pi's own getters read the last session bound to a shared loader. */
	thinkingLevel?: string;
	/** See plainShell in host/tool-registry. */
	plainShell?: () => boolean;
	/** Has Pi save its theme setting. Unlike `ctx.ui.setTheme` it takes a light/dark pair, for the next start. */
	saveTheme?: (setting: string) => void;
	/** Edits of the current turn, located before they run. */
	edits?: Map<string, EditPreview>;
	messages?: MessageTiming;
	animation?: WeakRef<ToolAnimation>;
	intents?: WeakRef<LocalIntents>;
	runtime?: WeakRef<{ readonly active: boolean }>;
	view?: WeakRef<{ terminal: object; requestRender?: () => void; invalidate?: () => void }>;
}

// Pi loads the two entry points independently. Old prototype callbacks must see
// the same weak associations after a reload, without retaining a current session.
const key = Symbol.for("pi-claude-code-ui:config:v3");
interface ConfigState {
	visualEpoch?: number;
	managers: WeakMap<object, SessionConfig>;
	views: WeakMap<object, SessionConfig>;
	scope: AsyncLocalStorage<{ config: SessionConfig; view: SessionConfig["view"] | false } | undefined>;
	warned: WeakSet<object>;
	/** Sessions whose base tools were looked at before the first merge, and what did not fit. */
	enhanced: WeakMap<object, { problem?: string }>;
	enhancementWarned?: boolean;
	/** Diffs that will be drawn again once their colors are known. Tests wait for it to empty. */
	coloring?: { readonly size: number };
}
const shared = globalThis as typeof globalThis & { [key]?: ConfigState };
export function configs(): ConfigState {
	return shared[key] ??= { managers: new WeakMap(), views: new WeakMap(), scope: new AsyncLocalStorage(), warned: new WeakSet(), enhanced: new WeakMap() };
}

/** The session whose view or event the current call belongs to. */
export const currentConfig = (): SessionConfig | undefined => configs().scope.getStore()?.config;

export const COMPONENT_PARENT = Symbol.for("pi-claude-style-tools:component-parent");
export const TOOL_GROUP = Symbol.for("pi-claude-code-ui:tool-group:v1");

export function viewConfig(component: any): SessionConfig | undefined {
	const { views } = configs();
	let node = component;
	for (let depth = 0; node && depth < 64; depth++, node = node[COMPONENT_PARENT]) {
		const ui = node[TOOL_GROUP] === true ? node.toolUI : node.ui;
		const config = views.get(ui) ?? views.get(node) ?? views.get(node.terminal);
		if (config) return config;
	}
	return undefined;
}

export function sessionConfig(manager: object): SessionConfig | undefined {
	return configs().managers.get(manager);
}

export function startConfig(ctx: ExtensionContext): void {
	const manager = ctx.sessionManager;
	if (!manager) return;
	const state = configs();
	const config = state.managers.get(manager);
	const trusted = ctx.isProjectTrusted();
	if (config && config.trusted === trusted) return;
	// Never fall back to a late pi.getSettings(): that may be another project's data.
	state.managers.set(manager, { values: pluginSettings(readUserSettings()), trusted, projectKeys: new Set(), thinkingLevel: config?.thinkingLevel, plainShell: config?.plainShell, saveTheme: config?.saveTheme });
	if (state.warned.has(manager)) return;
	state.warned.add(manager);
	const message = "pi-claude-code-ui: session settings unavailable; using user settings only.";
	warn(ctx, message);
}

function warn(ctx: ExtensionContext, message: string): boolean {
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
	else if (ctx.mode === "print" || ctx.mode === "json") console.error(message);
	else return false;
	return true;
}

/** Once per process: the tools run as Pi ships them, and only what this plugin adds is missing. */
export function diagnoseTools(ctx: ExtensionContext): void {
	const state = configs();
	const { problem } = state.enhanced.get(ctx.sessionManager) ?? { problem: "first tool merge" };
	if (!problem || state.enhancementWarned) return;
	state.enhancementWarned = warn(ctx, `pi-claude-code-ui: this Pi version changed its internals (${problem}). Tools run normally, but bash labels and some diffs may be missing.`);
}

// The WeakRef itself identifies an attachment, even when Pi reuses the same
// editor, TUI and terminal across a reload.
export function liveView(config: SessionConfig, view = config.view) {
	const ui = view?.deref();
	if (!ui || config.view !== view || configs().views.get(ui) !== config) return;
	if (ui.terminal && configs().views.get(ui.terminal) !== config) return;
	if (config.runtime && !config.runtime.deref()?.active) return;
	return ui;
}

/** The TUI behind ctx.ui. A widget factory is the one place Pi hands it out without replacing a component. */
export function hostTui(ctx: ExtensionContext): TUI | undefined {
	if (typeof ctx.ui.setWidget !== "function") return;
	const key = "pi-claude-code-ui:view";
	let found: TUI | undefined;
	ctx.ui.setWidget(key, tui => {
		found = tui;
		return { render: () => [], invalidate() {} };
	});
	// RPC ignores the factory, but would pass the removal on to its client.
	if (found) ctx.ui.setWidget(key, undefined);
	return found;
}

/**
 * An extension may run a child session on its parent's UI. Pi ends a session before it
 * starts the next one there, so a view that another live session owns is only borrowed.
 * The mode does not tell: a child bound without one gets "print" and still has the UI.
 */
export function borrowsView(config: SessionConfig, tui: TUI): boolean {
	const owner = viewConfig(tui);
	return !!owner && owner !== config && !!liveView(owner);
}

export function bindView(ui: { terminal: object }, config: SessionConfig): () => void {
	const { views } = configs();
	const view = new WeakRef(ui);
	config.view = view;
	views.set(ui, config);
	const terminal = ui.terminal;
	if (terminal) views.set(terminal, config);
	return () => {
		if (config.view !== view) return;
		config.view = undefined;
		if (views.get(ui) === config) views.delete(ui);
		if (views.get(terminal) === config) views.delete(terminal);
	};
}
