import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { localIntentUnsupportedReason, type BashIntentMode } from "./bash-intent";
import { activeThemeName, SYSTEM_THEME_NAME } from "./host/terminal-theme";
import { activeView } from "./presentation/components";
import { resetThemePalette } from "./presentation/palette";
import { applyTerminalTheme, rebindUiChromeToTheme, restorePreviousTheme } from "./presentation/theme";
import { applyThinkingModeToChats, refreshToolDetail, ungroupActiveToolGroups } from "./presentation/transcript";
import { sessionConfig } from "./session/config";
import type { SessionRuntime } from "./session/runtime";
import { backgroundMode, bashIntentMode, persistSettings, saveSettings, type ThinkingMode } from "./session/scope";
import { readUserSettings } from "./settings/storage";

// What a command and a row of the settings panel both do to change a preference. Each saves it, shows it in
// the open transcript, and returns what a command says about it: nothing if it failed, which the user then knows.

export interface Notice {
	text: string;
	type: "info" | "warning";
}

type Outcome = Promise<Notice | undefined>;
const info = (text: string): Notice => ({ text, type: "info" });
const warning = (text: string): Notice => ({ text, type: "warning" });
export const onOff = (value: boolean): string => value ? "on" : "off";

export async function setToolStyle(ctx: ExtensionContext, style: ReturnType<typeof backgroundMode>): Outcome {
	if (!await saveSettings(ctx, { toolBackground: style })) return;
	activeView()?.requestRender?.();
	return info(`Tool style → ${style}`);
}

export async function setGrouping(ctx: ExtensionContext, on: boolean): Outcome {
	if (!await saveSettings(ctx, { groupToolCalls: on })) return;
	if (!on) ungroupActiveToolGroups();
	activeView()?.requestRender?.();
	return info(`Tool grouping: ${onOff(on)}${on ? " (future adjacent tool rows)" : ""}`);
}

export async function setThinkingMode(ctx: ExtensionContext, mode: ThinkingMode): Outcome {
	if (!await saveSettings(ctx, { thinkingMode: mode })) return;
	applyThinkingModeToChats();
	activeView()?.requestRender?.();
	return info(`Thinking → ${mode}${
		mode === "live" ? " (only the active thinking expands)"
		: mode === "full" ? " (thinking always expanded)"
		: " (only the latest message keeps its thinking)"
	}`);
}

/** 0 shows all of it. */
export async function setThinkingPreview(ctx: ExtensionContext, lines: number): Outcome {
	if (!await saveSettings(ctx, { thinkingFoldPreviewLines: lines })) return;
	applyThinkingModeToChats();
	activeView()?.requestRender?.();
	return info(lines ? `Thinking preview: the last ${lines} line${lines === 1 ? "" : "s"} while it streams` : "Thinking preview: off");
}

export async function setBashIntent(ctx: ExtensionContext, mode: BashIntentMode): Outcome {
	const active = bashIntentMode();
	if (!await persistSettings(ctx, { bashIntent: mode })) return;
	const unsupported = mode === "local" ? localIntentUnsupportedReason() : undefined;
	if (unsupported) return warning(`Bash labels → local saved, but ${unsupported}; it will stay off here.`);
	if (sessionConfig(ctx.sessionManager)?.projectKeys.has("bashIntent")) {
		return warning(`Bash labels → ${mode} saved, but this project's settings override it.`);
	}
	return info(mode === active
		? `Bash labels: ${mode} (already active)`
		: `Bash labels → ${mode}. Applies after /reload or on the next start.`);
}

export async function setLiveOutput(ctx: ExtensionContext, on: boolean): Outcome {
	if (!await saveSettings(ctx, { liveToolPreview: on })) return;
	refreshToolDetail();
	return info(`Live output: ${onOff(on)}`);
}

export async function setExtraDetail(ctx: ExtensionContext, on: boolean): Outcome {
	if (!await saveSettings(ctx, { extraToolOutputExpanded: on })) return;
	refreshToolDetail();
	return info(`Extra tool detail: ${onOff(on)}`);
}

export async function setThemeAdaptive(ctx: ExtensionContext, on: boolean): Outcome {
	if (!await saveSettings(ctx, { themeAdaptive: on })) return;
	if (!on) resetThemePalette();
	rebindUiChromeToTheme(ctx);
	return info(`Theme adaptive: ${on ? "on — colors follow pi theme" : "off — fixed Claude palette"}`);
}

export async function setTerminalTheme(ctx: ExtensionContext, runtime: SessionRuntime | undefined, on: boolean): Outcome {
	if (on) {
		if (!await applyTerminalTheme(ctx, runtime, { announce: false, reportUnavailable: true })) return;
		return info("Terminal colors: on — pi's theme now follows the terminal (Ghostty, Rex, ...)");
	}
	// Explicit false: unset means on (the default).
	const previous = readUserSettings().terminalThemePrevious;
	if (!await saveSettings(ctx, { terminalTheme: false, terminalThemePrevious: undefined })) return;
	runtime?.stopFocus();
	const restored = restorePreviousTheme(ctx, previous);
	if (restored) return info(`Terminal colors: off — restored theme "${restored}"`);
	return (activeThemeName(ctx.ui) === SYSTEM_THEME_NAME ? warning : info)("Terminal colors: off — pick a theme with /settings");
}
