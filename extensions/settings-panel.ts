import { getSettingsListTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Spacer, truncateToWidth } from "@earendil-works/pi-tui";

import { BASH_INTENT_MODES, normalizeBashIntentMode, type BashIntentMode } from "./bash-intent";
import {
	setBashIntent, setExtraDetail, setGrouping, setLiveOutput, setTerminalTheme, setThemeAdaptive, setThinkingMode,
	setThinkingPreview, setToolStyle, type Notice,
} from "./preferences";
import { themeAdaptiveEnabled } from "./presentation/palette";
import { terminalThemeEnabled } from "./presentation/theme";
import type { SessionRuntime } from "./session/runtime";
import {
	backgroundMode, extraDetail, getThinkingMode, liveToolPreviewEnabled, THINKING_MODES, thinkingPreviewLines,
	toolGroupingEnabled, withSettings, type ThinkingMode,
} from "./session/scope";
import { readUserSettings } from "./settings/storage";

interface Row {
	label: string;
	description: string;
	values: readonly string[];
	current(): string;
	set(value: string): Promise<Notice | undefined>;
}

function settingRows(ctx: ExtensionCommandContext, runtime: SessionRuntime): Row[] {
	const toggle = (label: string, description: string, enabled: () => boolean, set: (on: boolean) => Promise<Notice | undefined>): Row => ({
		label, description, values: ["on", "off"], current: () => enabled() ? "on" : "off", set: (value) => set(value === "on"),
	});
	const preview = () => String(thinkingPreviewLines() || "off");
	return [
		{
			label: "Tool style", description: "Rules around each tool, no rules, or pi's own backgrounds",
			values: ["outlines", "transparent", "default"], current: backgroundMode,
			set: (value) => setToolStyle(ctx, value as ReturnType<typeof backgroundMode>),
		},
		toggle("Group tool calls", "Fold consecutive tool calls into one row", toolGroupingEnabled, (on) => setGrouping(ctx, on)),
		{
			label: "Thinking", description: "live: only thinking in progress is open. full: always open. latest: like live, and only the newest message keeps its thinking",
			values: THINKING_MODES, current: getThinkingMode, set: (value) => setThinkingMode(ctx, value as ThinkingMode),
		},
		{
			label: "Thinking preview", description: "Last lines of thinking to show while it streams and pi hides thinking (ctrl+t); off shows all of it",
			values: [...new Set(["off", "3", "5", "10", preview()])], current: preview,
			set: (value) => setThinkingPreview(ctx, value === "off" ? 0 : Number(value)),
		},
		{
			label: "Bash labels", description: "Who writes the purpose shown on bash rows. Applies after /reload",
			// The session keeps the mode it was built with.
			values: BASH_INTENT_MODES, current: () => normalizeBashIntentMode(readUserSettings().bashIntent),
			set: (value) => setBashIntent(ctx, value as BashIntentMode),
		},
		toggle("Live output", "Show the latest output lines while a tool runs", liveToolPreviewEnabled, (on) => setLiveOutput(ctx, on)),
		toggle("Extra detail", "Higher line limits in opened rows, same as ctrl+shift+o", extraDetail, (on) => setExtraDetail(ctx, on)),
		toggle("Follow pi theme", "Borders, connectors and diffs take their colors from the pi theme; off keeps the fixed Claude palette", themeAdaptiveEnabled, (on) => setThemeAdaptive(ctx, on)),
		toggle("Terminal colors", "pi's theme follows the terminal's own palette (pi 1.4 or newer)", terminalThemeEnabled, (on) => setTerminalTheme(ctx, runtime, on)),
	];
}

/** Not to be called in a session's scope: Pi leaves `custom` pending when the session ends first. */
export async function openSettingsPanel(ctx: ExtensionCommandContext, runtime: SessionRuntime): Promise<void> {
	const { ui } = ctx;
	const typed = ui.getEditorText();
	await ui.custom<void>((tui, theme, _keys, done) => {
		const rows = withSettings(ctx, () => settingRows(ctx, runtime));
		const items = withSettings(ctx, () => rows.map((row) => ({
			id: row.label, label: row.label, description: row.description, values: [...row.values], currentValue: row.current(),
		})));
		// One change at a time, in the order they were made. The list already shows the new value, so it is only read
		// back after the last one. What has not started when the session ends is dropped.
		let changes = Promise.resolve(), waiting = 0;
		const change = async (row: Row, value: string) => {
			try {
				if (!runtime.active) return;
				const notice = await withSettings(ctx, () => row.set(value));
				if (notice?.type === "warning" && runtime.active) ui.notify(notice.text, "warning");
			} catch (error) {
				if (runtime.active) ui.notify(`${row.label}: ${error instanceof Error ? error.message : error}`, "error");
			} finally {
				if (!--waiting && runtime.active) {
					withSettings(ctx, () => { for (const row of rows) list.updateValue(row.label, row.current()); });
					tui.requestRender();
				}
			}
		};
		const list = new SettingsList(items, items.length, {
			...getSettingsListTheme(),
			// The one color Pi applies in advance; the panel can change the theme.
			get cursor() { return getSettingsListTheme().cursor; },
		}, (id, value) => {
			waiting++;
			changes = changes.then(() => change(rows.find((row) => row.label === id)!, value));
		}, () => {
			done();
			// Pi 1.0.1 puts back `[paste #1 …]` without what was pasted. Now, not after `custom`: the next key may be here already.
			if (ui.getEditorText() !== typed) ui.setEditorText(typed);
		});
		const panel = new Container();
		panel.addChild({ render: (width) => [truncateToWidth(` ${theme.fg("accent", theme.bold("Tool display"))}`, width)], invalidate() {} });
		panel.addChild(new Spacer(1));
		panel.addChild(list);
		return Object.assign(panel, {
			// Pi looks for both on the component it was given.
			capturesViewportInput: true,
			handleInput(data: string) {
				list.handleInput(data);
				tui.requestRender();
			},
		});
	});
}
