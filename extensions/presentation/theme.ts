import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

import { activeThemeName, SYSTEM_THEME_NAME, systemThemeAvailable } from "../host/terminal-theme";
import { activeView } from "./components";
import {
	applyDiffPalette, applyThemePaletteIfNeeded, autoDeriveBgFromTheme, bumpToolBranchVisualEpoch,
	invalidateThemePaletteCache, palette, safeBgAnsi, safeFgAnsi, syncDiffShikiTheme, themeAdaptiveEnabled,
	themePaletteFingerprint,
} from "./palette";
import { themeAppearance } from "./theme-colors";
import type { SessionRuntime } from "../session/runtime";
import { applyPreference, outsideSession, persistSettings, readSettings } from "../session/scope";
import type { SettingsFile } from "../settings/settings";
import { readUserSettings } from "../settings/storage";

// ---------------------------------------------------------------------------
// terminalTheme: pi follows the terminal's own palette (Ghostty, Rex, ...).
// ---------------------------------------------------------------------------

/** On by default; `terminalTheme: false` (or `/cc-theme terminal off`) turns it off. */
export function terminalThemeEnabled(): boolean {
	return readSettings().terminalTheme !== false;
}

/** `pi --use-theme <name>` picks the theme for this run. */
export function themeChosenOnCommandLine(): boolean {
	return process.argv.some((arg) => arg === "--use-theme" || arg.startsWith("--use-theme="));
}

/**
 * Switch pi to its terminal-palette theme and keep it in sync. Returns false if unavailable.
 * `reportUnavailable` is off for the default-on startup path, so older pi versions stay quiet.
 */
export async function applyTerminalTheme(ctx: ExtensionContext, runtime: SessionRuntime | undefined, options: { announce: boolean; reportUnavailable: boolean }): Promise<boolean> {
	if (!ctx?.hasUI) return false;
	if (!systemThemeAvailable(ctx.ui)) {
		if (options.reportUnavailable) {
			ctx.ui.notify("Terminal colors need pi's built-in `system` theme (pi 1.4 or newer).", "error");
		}
		return false;
	}
	const current = activeThemeName(ctx.ui);
	const user = readUserSettings();
	const previous = typeof user.theme === "string" && user.theme ? user.theme : current;
	const patch: SettingsFile = options.announce ? {} : { terminalTheme: true };
	if (current !== SYSTEM_THEME_NAME && previous && previous !== SYSTEM_THEME_NAME) patch.terminalThemePrevious = previous;
	const changed = Object.keys(patch).length > 0;
	const prior = changed ? await persistSettings(ctx, patch) : {};
	if (!prior) return false;
	if (current !== SYSTEM_THEME_NAME) {
		const result = outsideSession(() => ctx.ui.setTheme(SYSTEM_THEME_NAME));
		if (!result?.success) {
			if (changed) await persistSettings(ctx, prior, patch);
			ctx.ui.notify(`Could not switch to the terminal theme: ${result?.error ?? "unknown error"}`, "error");
			return false;
		}
		if (options.announce) {
			// Pi renders a resumed session's transcript right after session_start; post the
			// notice on the next tick so it lands below that history instead of above it.
			const message = `Theme follows the terminal's colors (was "${previous ?? current}"). /cc-theme terminal off switches back and keeps it.`;
			runtime?.defer(() => {
				try {
					ctx.ui.notify(message, "info");
				} catch { /* session replaced in the meantime */ }
			}, 0);
		}
	}
	if (changed) applyPreference(ctx, patch);
	runtime?.followFocus(!options.announce);
	return true;
}

/** Turn terminalTheme off and restore the theme that was active before it. */
export function restorePreviousTheme(ctx: ExtensionContext, previous?: string): string | undefined {
	if (!ctx?.hasUI || typeof previous !== "string" || !previous || activeThemeName(ctx.ui) !== SYSTEM_THEME_NAME) return undefined;
	let name = previous;
	if (previous.includes("/")) {
		// ctx.ui.setTheme takes one theme name; pick the pair member for the current appearance.
		const [light, dark] = previous.split("/");
		name = themeAppearance(ctx.ui.theme) === "light" ? light : dark;
	}
	const result = outsideSession(() => ctx.ui.setTheme(name));
	return result?.success ? name : undefined;
}

/** Re-derive borders, branches, diffs, and spinner keys from the active pi theme (no cross-extension deps). */
export function rebindUiChromeToTheme(ctx: ExtensionContext): void {
	if (!ctx?.hasUI) return;
	const theme = ctx.ui?.theme;
	invalidateThemePaletteCache();
	applyDiffPalette();

	applyThemePaletteIfNeeded(theme);
	syncDiffShikiTheme(theme);
	if (themeAdaptiveEnabled() && typeof theme?.getFgAnsi === "function" && !palette().hasExplicitBgConfig) {
		autoDeriveBgFromTheme(theme);
		palette().autoDerivePending = false;
	}
	bumpToolBranchVisualEpoch();
	const ui = activeView();
	ui?.invalidate?.();
	ui?.requestRender?.();
}

// Other extensions can replace the theme or mutate the same proxy during
// startup. Poll the inputs, not the entire transcript, on the delayed passes.
export function watchStartupTheme(ctx: ExtensionContext, runtime: SessionRuntime, reason: string): void {
	const signature = (theme: Theme) => theme && [
		theme.name, themePaletteFingerprint(theme), safeFgAnsi(theme, "dim"), safeFgAnsi(theme, "text"),
		safeBgAnsi(theme, "toolSuccessBg"), safeBgAnsi(theme, "userMessageBg"), safeBgAnsi(theme, "selectedBg"),
	].join("\u001f");
	let previous = ctx.ui.theme;
	let colors = signature(previous);
	const check = () => {
		try {
			const theme = ctx.ui.theme;
			const next = signature(theme);
			if (theme === previous && next === colors) return;
			rebindUiChromeToTheme(ctx);
			previous = theme;
			colors = next;
		} catch { /* best effort for late theme changes */ }
	};
	runtime.defer(check, 0);
	if (reason === "resume" || reason === "new" || reason === "fork") {
		runtime.defer(check, 48);
		runtime.defer(check, 120);
	}
}
