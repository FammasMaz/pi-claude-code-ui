import type { ExtensionAPI, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";

import { LocalIntents, localIntentUnsupportedReason, normalizeBashIntentMode } from "./bash-intent";
import { registerCommands } from "./commands";
import { recordBash } from "./execution/bash-record";
import { previewEdits, recordEdits } from "./execution/edit-record";
import { recordWrites } from "./execution/write-record";
import { supportsHost } from "./host/compatibility";
import { activeThemeName, SYSTEM_THEME_NAME } from "./host/terminal-theme";
import { observeMerge } from "./host/tool-registry";
import { claimRenderers, createResolver } from "./host/tool-renderers";
import { sanitizeToolResultForDisplay, stripMarks } from "./presentation/ansi";
import { installPromptMarkerEditor } from "./presentation/bind";
import { DRAWN } from "./presentation/components";
import { applyThemePaletteIfNeeded, resetUnboundPalette } from "./presentation/palette";
import { applyTerminalTheme, rebindUiChromeToTheme, terminalThemeEnabled, themeChosenOnCommandLine } from "./presentation/theme";
import { registerThinkingLabels } from "./presentation/thinking";
import type { RowRenderers } from "./presentation/tool-row";
import { applyPatchRow } from "./presentation/tools/apply-patch";
import { codemodeRow } from "./presentation/tools/codemode";
import { editRow } from "./presentation/tools/edit";
import { findRow, grepRow, lsRow, readRow } from "./presentation/tools/files";
import { genericRow } from "./presentation/tools/generic";
import { rememberCommand } from "./presentation/tools/rtk";
import { describeBashEdits, shellRow } from "./presentation/tools/shell";
import { describeWrite, writeRow } from "./presentation/tools/write";
import { holdTranscript } from "./presentation/transcript";
import { borrowsView, configs, diagnoseTools, hostTui, liveView, sessionConfig, startConfig } from "./session/config";
import { MessageTiming } from "./session/messages";
import { SessionRuntime } from "./session/runtime";
import { bashIntentMode, inView, outsideSession, readSettings, resetUserDefaults, withSettings } from "./session/scope";
import { isMcpToolName, ALWAYS_DRAWN_TOOL_NAMES } from "./shared/tool-names";

export default function (pi: ExtensionAPI) {
	if (!supportsHost(pi)) return;
	const sessions = new WeakMap<object, SessionRuntime>();
	// Kept apart from the shared config, which the other entry point may drop first at shutdown.
	const intents = new WeakMap<object, LocalIntents>();
	// A session's edit definition, while it is still ours.
	const editors = new WeakMap<object, () => ToolDefinition<any, any> | undefined>();
	const closeIntents = (manager: object) => {
		intents.get(manager)?.close();
		intents.delete(manager);
	};
	const drawn = new Map<string, ReturnType<typeof claimRenderers>>();
	// Pi also draws outside a mounted row, for HTML exports and history before session_start.
	// Such a call has no session, and cannot borrow the settings of a command that triggered it.
	const drawInView = <T>(theme: Theme, run: () => T): T => inView(undefined, () => {
		// First: what a row keeps depends on the colors it was made with.
		applyThemePaletteIfNeeded(theme);
		return run();
	});
	const draw = ({ renderCall, renderResult }: RowRenderers) => claimRenderers({
		renderCall(args, theme, ctx) {
			ctx.state[DRAWN] = true;
			return drawInView(theme, () => renderCall(args, theme, ctx));
		},
		renderResult(result, options, theme, ctx) {
			ctx.state[DRAWN] = true;
			// Strip transient Magic Context tags from the display copy only.
			return drawInView(theme, () => renderResult(sanitizeToolResultForDisplay(result), options, theme, ctx));
		},
	});
	resetUserDefaults();
	resetUnboundPalette();
	registerThinkingLabels(pi);
	registerCommands(pi, (ctx) => sessions.get(ctx.sessionManager));

	pi.on("session_start", (_, ctx) => {
		startConfig(ctx);
		const config = sessionConfig(ctx.sessionManager);
		if (!config) return;
		config.messages = new MessageTiming();
		closeIntents(ctx.sessionManager);
		// Labels are only drawn: a session without a UI asks for none.
		if (!ctx.hasUI || normalizeBashIntentMode(config.values.bashIntent) !== "local" || localIntentUnsupportedReason()) return;
		const labels = new LocalIntents(message => {
			try {
				ctx.ui.notify(message, "warning");
			} catch { /* session replaced */ }
		});
		intents.set(ctx.sessionManager, labels);
		config.intents = new WeakRef(labels);
	});
	let localIntentProblemShown = false;
	pi.on("session_start", (_, ctx) => withSettings(ctx, async () => {
		if (!ctx.hasUI) return;
		const config = sessionConfig(ctx.sessionManager);
		const tui = config && hostTui(ctx);
		// Editor, theme and focus reports of a borrowed UI are the owner's.
		if (tui && borrowsView(config, tui)) return;
		const intentProblem = bashIntentMode() === "local" ? localIntentUnsupportedReason() : undefined;
		if (intentProblem && !localIntentProblemShown) {
			localIntentProblemShown = true;
			ctx.ui.notify(`Bash labels: ${intentProblem}, so they are off. /cc-tools intent model|off`, "warning");
		}
		let runtime: SessionRuntime | undefined;
		if (ctx.mode === "tui") {
			sessions.get(ctx.sessionManager)?.dispose();
			runtime = new SessionRuntime(ctx, stripMarks);
			sessions.set(ctx.sessionManager, runtime);
			installPromptMarkerEditor(ctx, runtime);
		}
		// terminalTheme (on by default): switch to, and stay on, the theme built from the
		// terminal's palette. `pi --use-theme <name>` still wins for that run.
		if (terminalThemeEnabled() && !(themeChosenOnCommandLine() && activeThemeName(ctx.ui) !== SYSTEM_THEME_NAME)) {
			await applyTerminalTheme(ctx, runtime, { announce: true, reportUnavailable: readSettings().terminalTheme === true });
		}
		if (!runtime || runtime.active) rebindUiChromeToTheme(ctx);
	}));

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName !== "bash") return;
		const command = event.args?.command;
		const config = sessionConfig(ctx.sessionManager);
		if (!config || typeof command !== "string" || !command.trim()) return;
		rememberCommand(config, event.toolCallId, command);
	});

	const cwd = process.cwd();
	drawn.set("read", draw(readRow(cwd)));
	drawn.set("bash", draw(shellRow(true, cwd)));
	drawn.set("powershell", draw(shellRow(false, cwd)));
	drawn.set("grep", draw(grepRow));
	drawn.set("find", draw(findRow));
	drawn.set("ls", draw(lsRow(cwd)));
	drawn.set("write", draw(writeRow(cwd)));
	drawn.set("edit", draw(editRow(cwd)));
	drawn.set("apply_patch", draw(applyPatchRow(cwd)));

	pi.on("message_end", async ({ message }, ctx) => {
		const config = sessionConfig(ctx.sessionManager);
		if (!config || message.role !== "assistant") return;
		// Only a row on screen shows lines before the edit runs, and only Pi's own edit works on this machine for sure.
		// Another copy of the plugin may hold it, and the lines.
		const definition = editors.get(ctx.sessionManager)?.();
		if (!definition) return;
		config.edits = undefined;
		if (!liveView(config) || !["toolUse", "stop"].includes(message.stopReason)) return;
		config.edits = await outsideSession(() => previewEdits(message.content, definition, ctx.cwd));
	});
	pi.on("turn_end", (_, ctx) => {
		const config = sessionConfig(ctx.sessionManager);
		if (config) config.edits = undefined;
	});

	pi.on("agent_start", (_, ctx) => sessions.get(ctx.sessionManager)?.startAnimation());
	pi.on("agent_end", (_, ctx) => sessions.get(ctx.sessionManager)?.stopAnimation());
	pi.on("session_shutdown", async (_, ctx) => {
		const runtime = sessions.get(ctx.sessionManager), tui = runtime?.tui;
		let hold: (() => void) | undefined;
		try {
			// Draws rows of other extensions too.
			hold = tui && holdTranscript(tui);
		} finally {
			runtime?.dispose();
			sessions.delete(ctx.sessionManager);
			closeIntents(ctx.sessionManager);
			configs().managers.delete(ctx.sessionManager);
			configs().enhanced.delete(ctx.sessionManager);
		}
		hold?.();
	});
	pi.on("session_start", (_, ctx) => diagnoseTools(ctx));
	observeMerge(pi, createResolver(drawn, name => isMcpToolName(name) || ALWAYS_DRAWN_TOOL_NAMES.has(name), name => draw(name === "codemode" ? codemodeRow : genericRow(name))), {
		bash(definition, { sessionManager }) {
			const config = sessionConfig(sessionManager);
			return recordBash(definition, sessionManager.getCwd(), {
				purpose: normalizeBashIntentMode(config?.values.bashIntent) === "model",
				plain: config?.plainShell ?? (() => false),
				// Local labels are asked for only here, when a command really runs, never on redraws.
				onRun: (command, ctx) => intents.get(ctx?.sessionManager)?.request(command),
				describe: describeBashEdits,
			});
		},
		edit(definition, session) {
			const { sessionManager } = session;
			const enhanced = recordEdits(definition, sessionManager.getCwd(), (id, ctx) => sessionConfig(ctx?.sessionManager)?.edits?.get(id));
			const owner = new WeakRef(session);
			editors.set(sessionManager, () => {
				const session = owner.deref();
				return session?.getActiveToolNames().includes("edit") && session.getToolDefinition("edit")?.execute === enhanced.execute ? enhanced : undefined;
			});
			return enhanced;
		},
		write: (definition, { sessionManager }) => recordWrites(definition, sessionManager.getCwd(), describeWrite),
	});
}
