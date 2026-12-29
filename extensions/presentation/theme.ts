import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { activeThemeName, SYSTEM_THEME_NAME, systemThemeAvailable } from "../host/terminal-theme";
import { activeView } from "./components";
import { resetPalette } from "./palette";
import { sessionConfig } from "../session/config";
import type { SessionRuntime } from "../session/runtime";
import { applyPreference, outsideSession, persistSettings, readSettings } from "../session/scope";
import type { SettingsFile } from "../settings/settings";
import { readUserSettings } from "../settings/storage";

/** Whether Pi's theme follows the colors of the terminal. */
export function terminalThemeEnabled(): boolean {
	return readSettings().terminalTheme !== false;
}

/** `pi --use-theme <name>` picks the theme for this run. */
export function themeChosenOnCommandLine(): boolean {
	return process.argv.some((arg) => arg === "--use-theme" || arg.startsWith("--use-theme="));
}

/** Has Pi follow the terminal's colors. False if it cannot, which only a user who asked for it is told. */
export async function applyTerminalTheme(ctx: ExtensionContext, runtime: SessionRuntime | undefined, options: { announce: boolean; reportUnavailable: boolean }): Promise<{ ok: boolean; overridden: boolean }> {
	if (!ctx?.hasUI) return { ok: false, overridden: false };
	if (!systemThemeAvailable(ctx.ui)) {
		if (options.reportUnavailable) {
			ctx.ui.notify("Terminal colors need pi's built-in `system` theme.", "error");
		}
		return { ok: false, overridden: false };
	}
	const current = activeThemeName(ctx.ui);
	const user = readUserSettings();
	const previous = typeof user.theme === "string" && user.theme ? user.theme : current;
	const patch: SettingsFile = options.announce ? {} : { terminalTheme: true };
	if (current !== SYSTEM_THEME_NAME && previous && previous !== SYSTEM_THEME_NAME) patch.terminalThemePrevious = previous;
	const changed = Object.keys(patch).length > 0;
	const prior = changed ? await persistSettings(ctx, patch) : {};
	if (!prior) return { ok: false, overridden: false };
	if (current !== SYSTEM_THEME_NAME) {
		const result = outsideSession(() => ctx.ui.setTheme(SYSTEM_THEME_NAME));
		if (!result?.success) {
			if (changed) await persistSettings(ctx, prior, patch);
			ctx.ui.notify(`Could not switch to the terminal theme: ${result?.error ?? "unknown error"}`, "error");
			return { ok: false, overridden: false };
		}
		if (options.announce) {
			// Later, as Pi has yet to draw a resumed session, and the notice belongs below that.
			const message = `Theme follows the terminal's colors (was "${previous ?? current}"). /cc-theme terminal off switches back and keeps it.`;
			runtime?.defer(() => {
				try {
					ctx.ui.notify(message, "info");
				} catch { /* session replaced in the meantime */ }
			}, 0);
		}
	}
	const overridden = changed ? applyPreference(patch) : false;
	runtime?.followFocus(!options.announce);
	return { ok: true, overridden };
}

/** Back to the theme from before terminalTheme. Returns what Pi's settings have now, or undefined if nothing was restored. */
export function restorePreviousTheme(ctx: ExtensionContext, previous?: string): string | undefined {
	if (!ctx?.hasUI || typeof previous !== "string" || !previous || activeThemeName(ctx.ui) !== SYSTEM_THEME_NAME) return undefined;
	let name = previous;
	if (previous.includes("/")) {
		// Pi's settings may name a pair, for a light and a dark terminal. setTheme takes one of them.
		const [light, dark] = previous.split("/").map((part) => part.trim());
		name = ctx.ui.theme.appearance === "light" ? light : dark;
	}
	if (!outsideSession(() => ctx.ui.setTheme(name))?.success) return undefined;
	const { saveTheme } = sessionConfig(ctx.sessionManager) ?? {};
	if (!saveTheme) return name;
	// Pi has saved the one name of a pair, or nothing if this project's settings already have it.
	outsideSession(() => saveTheme(previous));
	return previous;
}

/** Takes the colors of the plugin from Pi's theme again and draws everything anew. */
export function rebindUiChromeToTheme(ctx: ExtensionContext): void {
	if (!ctx?.hasUI) return;
	resetPalette(ctx.ui.theme);
	const ui = activeView();
	ui?.invalidate?.();
	ui?.requestRender?.();
}
