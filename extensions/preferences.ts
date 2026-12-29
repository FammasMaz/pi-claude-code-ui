import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { localIntentUnsupportedReason, type BashIntentMode } from "./bash-intent";
import { activeThemeName, SYSTEM_THEME_NAME } from "./host/terminal-theme";
import { activeView } from "./presentation/components";
import { applyTerminalTheme, rebindUiChromeToTheme, restorePreviousTheme } from "./presentation/theme";
import { applyThinkingModeToChats, refreshToolDetail, ungroupActiveToolGroups } from "./presentation/transcript";
import { sessionConfig } from "./session/config";
import type { SessionRuntime } from "./session/runtime";
import { backgroundMode, bashIntentMode, persistSettings, PROJECT_OVERRIDE_NOTE, projectOverrides, saveSettings, type ThinkingMode } from "./session/scope";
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
const savedNotice = (text: string, overridden: boolean): Notice => overridden ? warning(`${text} (${PROJECT_OVERRIDE_NOTE})`) : info(text);
export const onOff = (value: boolean): string => value ? "on" : "off";

export async function setToolStyle(ctx: ExtensionContext, style: ReturnType<typeof backgroundMode>): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { toolBackground: style });
	if (!saved) return;
	// The colors of a diff are mixed with what is behind it.
	rebindUiChromeToTheme(ctx);
	return savedNotice(`Tool style → ${style}`, overridden);
}

export async function setGrouping(ctx: ExtensionContext, on: boolean): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { groupToolCalls: on });
	if (!saved) return;
	if (!on) ungroupActiveToolGroups();
	activeView()?.requestRender?.();
	return savedNotice(`Tool grouping: ${onOff(on)}${on ? " (future adjacent tool rows)" : ""}`, overridden);
}

export async function setThinkingMode(ctx: ExtensionContext, mode: ThinkingMode): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { thinkingMode: mode });
	if (!saved) return;
	applyThinkingModeToChats();
	activeView()?.requestRender?.();
	return savedNotice(`Thinking → ${mode}${
		mode === "live" ? " (only the active thinking expands)"
		: mode === "full" ? " (thinking always expanded)"
		: " (only the latest message keeps its thinking)"
	}`, overridden);
}

/** 0 shows all of it. */
export async function setThinkingPreview(ctx: ExtensionContext, lines: number): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { thinkingFoldPreviewLines: lines });
	if (!saved) return;
	applyThinkingModeToChats();
	activeView()?.requestRender?.();
	return savedNotice(lines ? `Thinking preview: the last ${lines} line${lines === 1 ? "" : "s"} while it streams` : "Thinking preview: off", overridden);
}

export async function setBashIntent(ctx: ExtensionContext, mode: BashIntentMode): Outcome {
	const active = bashIntentMode();
	if (!await persistSettings(ctx, { bashIntent: mode })) return;
	const unsupported = mode === "local" ? localIntentUnsupportedReason() : undefined;
	if (unsupported) return warning(`Bash labels → local saved, but ${unsupported}; it will stay off here.`);
	if (projectOverrides(sessionConfig(ctx.sessionManager), { bashIntent: mode })) {
		return warning(`Bash labels → ${mode} saved, but this project's settings override it.`);
	}
	return info(mode === active
		? `Bash labels: ${mode} (already active)`
		: `Bash labels → ${mode}. Applies after /reload or on the next start.`);
}

export async function setLiveOutput(ctx: ExtensionContext, on: boolean): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { liveToolPreview: on });
	if (!saved) return;
	refreshToolDetail();
	return savedNotice(`Live output: ${onOff(on)}`, overridden);
}

export async function setExtraDetail(ctx: ExtensionContext, on: boolean): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { extraToolOutputExpanded: on });
	if (!saved) return;
	refreshToolDetail();
	return savedNotice(`Extra tool detail: ${onOff(on)}`, overridden);
}

export async function setThemeAdaptive(ctx: ExtensionContext, on: boolean): Outcome {
	const { saved, overridden } = await saveSettings(ctx, { themeAdaptive: on });
	if (!saved) return;
	rebindUiChromeToTheme(ctx);
	return savedNotice(`Theme adaptive: ${on ? "on — colors follow pi theme" : "off — fixed Claude palette"}`, overridden);
}

export async function setTerminalTheme(ctx: ExtensionContext, runtime: SessionRuntime | undefined, on: boolean): Outcome {
	if (on) {
		const { ok, overridden } = await applyTerminalTheme(ctx, runtime, { announce: false, reportUnavailable: true });
		if (!ok) return;
		return savedNotice("Terminal colors: on — pi's theme now follows the terminal (Ghostty, Rex, ...)", overridden);
	}
	// Explicit false: unset means on (the default).
	const previous = readUserSettings().terminalThemePrevious;
	const { saved, overridden } = await saveSettings(ctx, { terminalTheme: false });
	if (!saved) return;
	runtime?.stopFocus();
	const restored = restorePreviousTheme(ctx, previous);
	// Kept if it could not be restored. A pair may have "system" itself in it.
	if ((restored && restored === previous) || activeThemeName(ctx.ui) !== SYSTEM_THEME_NAME) await saveSettings(ctx, { terminalThemePrevious: undefined });
	if (restored) return savedNotice(`Terminal colors: off — restored theme "${restored}"${restored !== previous ? ` of "${previous}"; pick the pair again with /settings` : restored.includes("/") ? ", which follows light and dark again from the next start" : ""}`, overridden);
	return activeThemeName(ctx.ui) === SYSTEM_THEME_NAME
		? warning(`Terminal colors: off — pick a theme with /settings${overridden ? ` (${PROJECT_OVERRIDE_NOTE})` : ""}`)
		: savedNotice("Terminal colors: off — pick a theme with /settings", overridden);
}
