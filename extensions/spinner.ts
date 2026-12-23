import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import { HerdrReporter, herdrEnabled } from "./herdr";
import { supportsHost } from "./host/compatibility";
import { bindLoader } from "./host/loader";
import { observeMerge } from "./host/tool-registry";
import { bindView, borrowsView, configs, hostTui, liveView, sessionConfig, startConfig, type SessionConfig } from "./session/config";
import { WorkingLine } from "./working-line/working-line";

// Match OpenBrawd's spinner glyph set, with the final Ghostty frame restored
// to ✽ because the user's font-codepoint-map now centers it correctly.
function getDefaultSpinnerCharacters(): string[] {
	if (process.env.TERM === "xterm-ghostty") {
		return ["·", "✢", "✳", "✶", "✻", "✽"];
	}
	return process.platform === "darwin"
		? ["·", "✢", "✳", "✶", "✻", "✽"]
		: ["·", "✢", "*", "✶", "✻", "✽"];
}

const SPINNER_CHARS = getDefaultSpinnerCharacters();
const OB_FRAMES = [...SPINNER_CHARS, ...[...SPINNER_CHARS].reverse()];

interface SpinnerSession {
	line?: WorkingLine;
	herdr?: HerdrReporter;
	release?: () => void;
}

/** Restyle this session's loaders, using the view the main entry point bound when it is loaded. */
function attachLoader(ctx: ExtensionContext, config: SessionConfig, tui?: TUI): () => void {
	let closed = false;
	let release: (() => void) | undefined;
	let releaseView: (() => void) | undefined;
	const dispose = () => {
		closed = true;
		release?.();
		releaseView?.();
	};
	const session = {
		get active(): boolean {
			try {
				return !closed && ctx.hasUI;
			} catch {
				// Bare SDK disposal: the first to notice hands the methods back.
				dispose();
				return false;
			}
		},
	};
	// Without the main entry point, others can only tell from here whether this session lives.
	if (!config.runtime?.deref()?.active) config.runtime = new WeakRef(session);
	// Only the spinner is enabled, or it loads first.
	if (tui && !liveView(config)) releaseView = bindView(tui, config);
	release = bindLoader(config, OB_FRAMES, () => session.active);
	return dispose;
}

export default function (pi: ExtensionAPI) {
	if (!supportsHost(pi)) return;
	const sessions = new WeakMap<object, SpinnerSession>();
	const lineOf = (ctx: ExtensionContext) => sessions.get(ctx.sessionManager)?.line;
	const close = (manager: object) => {
		const session = sessions.get(manager);
		sessions.delete(manager);
		session?.line?.close();
		session?.release?.();
		session?.herdr?.close();
	};

	pi.on("session_start", async (event, ctx) => {
		startConfig(ctx);
		close(ctx.sessionManager);
		// Nested sessions without a UI neither animate nor report for the pane.
		if (!ctx.hasUI) return;
		const config = sessionConfig(ctx.sessionManager);
		const tui = config && hostTui(ctx);
		// The working line, the loaders and the Herdr pane of a borrowed UI are the owner's.
		if (tui && borrowsView(config, tui)) return;
		const session: SpinnerSession = {};
		sessions.set(ctx.sessionManager, session);
		if (ctx.mode === "tui") {
			session.line = new WorkingLine(ctx);
			session.release = config && attachLoader(ctx, config, tui);
		}
		if (!herdrEnabled()) return;
		session.herdr = new HerdrReporter(ctx);
		await session.herdr.start(event.reason);
	});

	pi.on("thinking_level_select", (event, ctx) => {
		const config = sessionConfig(ctx.sessionManager);
		if (config) config.thinkingLevel = event.level;
	});

	pi.on("before_agent_start", (_event, ctx) => lineOf(ctx)?.beginRequest());

	pi.on("agent_start", (_event, ctx) => {
		lineOf(ctx)?.beginRequest();
		sessions.get(ctx.sessionManager)?.herdr?.working();
	});

	pi.on("turn_start", (_event, ctx) => {
		lineOf(ctx)?.turnStart();
		// turn_start is the earliest UI-visible busy signal; cover cases where
		// agent_start already fired or is ordering-sensitive across reloads.
		sessions.get(ctx.sessionManager)?.herdr?.working();
	});

	pi.on("message_update", (event, ctx) => lineOf(ctx)?.messageUpdate(event.assistantMessageEvent));
	pi.on("message_end", (event, ctx) => lineOf(ctx)?.messageEnd(event.message));
	pi.on("tool_execution_start", (event, ctx) => lineOf(ctx)?.toolStart(event));
	pi.on("tool_execution_end", (event, ctx) => lineOf(ctx)?.toolEnd(event));
	pi.on("turn_end", (_event, ctx) => lineOf(ctx)?.turnEnd());
	pi.on("agent_end", (_event, ctx) => lineOf(ctx)?.agentEnd());

	// Prefer agent_settled over agent_end: pi may still auto-retry, compact, or
	// drain a follow-up queue after agent_end. Settled means truly idle.
	pi.on("agent_settled", (_event, ctx) => sessions.get(ctx.sessionManager)?.herdr?.settled());

	pi.on("session_shutdown", (_event, ctx) => {
		close(ctx.sessionManager);
		configs().managers.delete(ctx.sessionManager);
	});
	observeMerge(pi);
}
