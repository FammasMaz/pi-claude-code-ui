// Herdr lifecycle reporting
//
// Stock herdr pi screen detection only matches the literal "Working...".
// This extension replaces that text with themed spinner verbs (Cooking…,
// Syncing…, …), so herdr sidebars go idle/stale while pi is actually busy.
// When running inside herdr (HERDR_ENV=1), report working/idle over the
// socket only when herdr's official pi integration is not installed. The
// official integration owns the same lifecycle authority and must remain the
// sole reporter when present. UI is unchanged.

import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type HerdrAgentState = "working" | "idle";

const HERDR_ENV = process.env.HERDR_ENV;
const HERDR_SOCKET_PATH = process.env.HERDR_SOCKET_PATH;
const HERDR_SOCKET_ENDPOINT =
	process.platform === "win32" && HERDR_SOCKET_PATH
		? `\\\\.\\pipe\\${HERDR_SOCKET_PATH}`
		: HERDR_SOCKET_PATH;
const HERDR_PANE_ID = process.env.HERDR_PANE_ID;
// Must be exactly "herdr:pi" — herdr only grants full lifecycle authority
// (skip screen-manifest fallback) to that official source pair with agent "pi".
const HERDR_SOURCE = "herdr:pi";
const HERDR_INTEGRATION_MARKER = "HERDR_INTEGRATION_ID=pi";
let officialHerdrIntegrationInstalled: boolean | undefined;

function hasOfficialHerdrIntegration(): boolean {
	if (officialHerdrIntegrationInstalled !== undefined) {
		return officialHerdrIntegrationInstalled;
	}

	const agentDir = process.env.PI_CODING_AGENT_DIR
		|| join(homedir(), ".pi", "agent");

	try {
		const integrationPath = join(agentDir, "extensions", "herdr-agent-state.ts");
		officialHerdrIntegrationInstalled =
			existsSync(integrationPath)
			&& readFileSync(integrationPath, "utf8").includes(HERDR_INTEGRATION_MARKER);
	} catch {
		officialHerdrIntegrationInstalled = false;
	}
	return officialHerdrIntegrationInstalled;
}

export function herdrEnabled(): boolean {
	return HERDR_ENV === "1"
		&& !!HERDR_SOCKET_PATH
		&& !!HERDR_PANE_ID
		&& !hasOfficialHerdrIntegration();
}

function sendAttempt(request: unknown, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		let done = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const finish = (delivered: boolean) => {
			if (done) return;
			done = true;
			if (timeout) clearTimeout(timeout);
			socket.destroy();
			resolve(delivered);
		};

		const socket = net.createConnection(HERDR_SOCKET_ENDPOINT!);
		socket.on("error", () => finish(false));
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", () => finish(true));
		socket.on("end", () => finish(false));
		timeout = setTimeout(() => finish(false), timeoutMs);
		timeout.unref?.();
	});
}

/** Retried once, unless a newer report has made this one obsolete meanwhile. */
async function send(request: unknown, current: () => boolean): Promise<void> {
	if (await sendAttempt(request, 500) || !current()) return;
	await sendAttempt(request, 1500);
}

// A pane shows one agent. Its first live root session reports; another one in the
// same process may take over only once that session has ended. Reloads and separate
// loaders evaluate this module again, so the copies share the pane's state.
const paneKey = Symbol.for("pi-claude-code-ui:herdr-pane:v1");
const shared = globalThis as typeof globalThis & {
	[paneKey]?: { owner?: WeakRef<{ readonly active: boolean }>; seq: number };
};
const pane = shared[paneKey] ??= { seq: 0 };

// Herdr drops reports older than the last one it saw for the pane, also from an earlier process.
function nextSeq(): number {
	return pane.seq = Math.max(pane.seq + 1, Date.now() * 1000);
}

export class HerdrReporter {
	private readonly ctx: ExtensionContext;
	private closed = false;
	private sessionRef: Record<string, unknown> = {};
	private lastState?: HerdrAgentState;
	private queued?: { state: HerdrAgentState; seq: number };
	private sending = false;

	constructor(ctx: ExtensionContext) {
		this.ctx = ctx;
	}

	get active(): boolean {
		// Bare SDK dispose() invalidates ctx without emitting session_shutdown.
		try {
			return !this.closed && this.ctx.hasUI;
		} catch {
			return false;
		}
	}

	/** Announce the native session, then its state. A reload can happen in mid-run. */
	async start(reason?: string): Promise<void> {
		if (!this.claim()) return;
		await this.reportSession(reason);
		if (this.claim()) this.publish(this.ctx.isIdle() ? "idle" : "working", true);
	}

	working(): void {
		if (!this.claim()) return;
		void this.reportSession();
		this.publish("working");
	}

	settled(): void {
		if (this.claim() && this.ctx.isIdle()) this.publish("idle");
	}

	close(): void {
		if (this.active && this.owns()) this.publish("idle", true);
		this.closed = true;
	}

	private owns(): boolean {
		return pane.owner?.deref() === this;
	}

	private claim(): boolean {
		if (!this.active) return false;
		if (!this.owns()) {
			if (pane.owner?.deref()?.active) return false;
			pane.owner = new WeakRef(this);
		}
		const { sessionManager } = this.ctx;
		const file = sessionManager.getSessionFile();
		if (file?.startsWith("/")) this.sessionRef = { agent_session_path: file };
		else {
			const id = sessionManager.getSessionId();
			this.sessionRef = id ? { agent_session_id: id } : {};
		}
		return true;
	}

	private request(method: string, tag: string, params: Record<string, unknown>) {
		return {
			id: `${HERDR_SOURCE}:${tag}${Date.now()}:${Math.random().toString(36).slice(2)}`,
			method,
			params: { ...this.sessionRef, pane_id: HERDR_PANE_ID, source: HERDR_SOURCE, agent: "pi", ...params },
		};
	}

	private async reportSession(reason?: string): Promise<void> {
		if (!Object.keys(this.sessionRef).length) return;
		await send(this.request("pane.report_agent_session", "session:", { seq: nextSeq(), session_start_source: reason }), () => this.active);
	}

	private publish(state: HerdrAgentState, force = false): void {
		if (!force && state === this.lastState) return;
		this.lastState = state;
		this.queued = { state, seq: nextSeq() };
		if (!this.sending) void this.drain();
	}

	private async drain(): Promise<void> {
		this.sending = true;
		// An ended session may only say that it is idle, and only until another takes over.
		const current = (state: HerdrAgentState) => this.owns() && (this.active || state === "idle");
		while (this.queued && current(this.queued.state)) {
			const next = this.queued;
			this.queued = undefined;
			await send(this.request("pane.report_agent", "", next), () => !this.queued && current(next.state));
		}
		this.sending = false;
	}
}
