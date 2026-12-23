import { stripVTControlCharacters } from "node:util";

import type { ExtensionContext, MessageUpdateEvent, ToolExecutionEndEvent, ToolExecutionStartEvent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { sessionConfig } from "../session/config";
import { describeToolActivity } from "./activity";
import { Timer } from "./timer";
import { easeTokenCount, TokenCounter } from "./tokens";
import { pickVerb } from "./verbs";

const RESET = "\x1b[0m";
/** Until then the time is shown only next to something else. */
const SHOW_TIME_AFTER_MS = 30_000;
/** How long "thought for Ns" stays, into the next turn too. Shorter thinking is not mentioned. */
const THOUGHT_MS = 3_500;
const MIN_THOUGHT_MS = 100;
const TOKEN_FRAME_MS = 50;
const MIN_ACTIVITY_WIDTH = 10;
const TURN_TOOK_MS = 2_500;

type Theme = { getFgAnsi?(key: string): string } | undefined;

function firstColor(theme: Theme, ...keys: string[]): string | undefined {
	for (const key of keys) {
		// A theme throws for a key that it does not have.
		try {
			const color = theme?.getFgAnsi?.(key);
			if (color) return color;
		} catch { /* the next one */ }
	}
	return undefined;
}

function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
	if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
	return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

// Costly to make, and the line is built for every step of the count.
const COUNT = new Intl.NumberFormat("en-US");

/** The working line of one TUI session: verb or running tool, thinking, token count and time. */
export class WorkingLine {
	private readonly ctx: ExtensionContext;
	/** What the line shows now, unless it is Pi's own. */
	private message?: string;
	/** Between the start and the end of a turn. */
	private isActive = false;
	/** When the request began, 0 between requests, and when its latest turn did. */
	private requestedAt = 0;
	private turnAt = 0;
	private verb = "";
	/** Those that run now. The latest names the line. */
	private readonly tools = new Map<string, { name: string; args: unknown }>();
	private readonly tokens = new TokenCounter();
	/** On its way to the total. */
	private shownTokens = 0;
	/** Since when the model thinks, or how long it just did. */
	private thinking?: { since: number } | { took: number };

	/** Every second. */
	private readonly refresh = new Timer();
	private readonly count = new Timer();
	private readonly redraw = new Timer();
	/** While these run, "thought for Ns" and "Turn took Ns" are shown. */
	private readonly thought = new Timer();
	private readonly turnTook = new Timer();

	constructor(ctx: ExtensionContext) {
		this.ctx = ctx;
	}

	/** Steering and follow-ups within a request change neither its time nor its count. */
	beginRequest(now = Date.now()): void {
		if (this.requestedAt) return;
		this.requestedAt = now;
		this.resetTokens();
	}

	turnStart(): void {
		this.isActive = true;
		this.turnAt = Date.now();
		this.beginRequest(this.turnAt);
		this.verb = pickVerb();
		this.tokens.dropStream();
		this.turnTook.stop();
		if (this.thinking && "since" in this.thinking) this.thinking = undefined;
		this.update(true);
		this.keepUpdating();
	}

	messageUpdate(event: MessageUpdateEvent["assistantMessageEvent"]): void {
		const hadTokens = this.tokens.total > 0;
		this.tokens.update(event);
		if (event.type === "thinking_start") {
			this.thought.stop();
			this.thinking = { since: Date.now() };
		} else if (event.type === "thinking_end") this.endThinking();
		else {
			// From now on it shows the time, which changes on the second.
			if (!hadTokens && this.tokens.total > 0) this.keepUpdating();
			return this.countUp();
		}
		this.update(true);
		this.keepUpdating();
		// Pi may have drawn this frame already.
		this.redraw.start(0, () => this.update(true));
	}

	messageEnd(message: { role: string }): void {
		if (message.role !== "assistant") return;
		this.tokens.finish(message);
		if (this.isActive) this.update();
		this.countUp();
	}

	toolStart({ toolCallId, toolName, args }: ToolExecutionStartEvent): void {
		this.tools.set(toolCallId, { name: toolName, args });
		if (this.isActive) this.update(true);
	}

	toolEnd({ toolCallId }: ToolExecutionEndEvent): void {
		if (this.tools.delete(toolCallId) && this.isActive) this.update(true);
	}

	turnEnd(): void {
		this.isActive = false;
		this.stopUpdating();
		this.tokens.dropStream();
		if (!this.isLive()) return;
		this.show(`${RESET}${this.colors().status}✻ Turn took ${formatDuration(this.elapsed)}${RESET}`);
		this.turnTook.start(TURN_TOOK_MS, () => this.show());
	}

	/** Pi ends the agent right after its last turn: what that took stays for its time. */
	agentEnd(): void {
		this.isActive = false;
		this.requestedAt = 0;
		this.tools.clear();
		if (!this.turnTook.isRunning) this.clear();
	}

	close(): void {
		this.isActive = false;
		this.tools.clear();
		this.clear();
	}

	private get elapsed(): number {
		return Date.now() - (this.requestedAt || this.turnAt);
	}

	/** False once the session was replaced: a bare SDK dispose() tells nobody, and leaves a context that throws. */
	private isLive(): boolean {
		try {
			return this.ctx.hasUI;
		} catch {
			this.isActive = false;
			this.stopTimers();
			return false;
		}
	}

	/** Pi's own message without one. */
	private show(message?: string): void {
		this.message = message;
		if (!this.isLive()) return;
		try {
			this.ctx.ui.setWorkingMessage(message);
		} catch { /* The session ends. */ }
	}

	/** `always`: Pi may have put its own message there since. */
	private update(always = false): void {
		if (!this.isLive()) return;
		const message = this.compose();
		if (always || message !== this.message) this.show(message);
	}

	/** Asks for the colors each time, as the theme and the settings may change. */
	private colors(): { verb: string; status: string } {
		const settings = sessionConfig(this.ctx.sessionManager)?.values;
		const theme = settings?.themeAdaptive === false ? undefined : this.ctx.ui?.theme as Theme;
		return {
			verb: firstColor(theme, settings?.spinnerVerbColor || "borderAccent", "accent") ?? "\x1b[38;2;215;119;87m",
			status: firstColor(theme, settings?.spinnerStatusColor || "muted", "muted") ?? "\x1b[38;2;153;153;153m",
		};
	}

	private compose(): string {
		const { thinking, shownTokens, elapsed } = this, colors = this.colors();
		const status: string[] = [];
		if (thinking) status.push("took" in thinking ? `thought for ${Math.max(1, Math.round(thinking.took / 1000))}s` : `thinking${this.effort()}`);
		if (shownTokens > 0) status.push(`↓ ${COUNT.format(shownTokens)} tokens`);
		if (status.length > 0 || elapsed > SHOW_TIME_AFTER_MS) status.push(formatDuration(elapsed));
		let more = this.tools.size > 1 ? ` (+${this.tools.size - 1} more)` : "";
		const text = stripVTControlCharacters(this.activity()).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
		const ending = () => status.length > 0 ? ` (${status.join(" · ")})` : "";
		// A line that wraps moves everything above it. Next to the text are Pi's margins, the spinner and the "…".
		const room = () => (process.stdout.columns ?? Infinity) - 5 - visibleWidth(more + ending());
		// In a narrow window the start of the activity tells more than the thinking, the tokens or the other tools.
		const isCramped = () => room() < Math.min(MIN_ACTIVITY_WIDTH, visibleWidth(text));
		while (status.length > 1 && isCramped()) status.shift();
		if (isCramped()) more = "";
		const activity = stripVTControlCharacters(truncateToWidth(text, Math.max(0, room()), "")).trimEnd();
		// Pi wraps the message in its own color; a theme may also dim that one.
		return `${RESET}${colors.verb}${activity}${more}…${RESET}${ending() && `${colors.status}${ending()}${RESET}`}`;
	}

	private activity(): string {
		const latest = [...this.tools.values()].at(-1);
		return latest ? describeToolActivity(latest.name, latest.args) : this.verb;
	}

	private effort(): string {
		const level = sessionConfig(this.ctx.sessionManager)?.thinkingLevel;
		return !level || level === "off" ? "" : ` with ${level} effort`;
	}

	private endThinking(): void {
		if (!this.thinking || !("since" in this.thinking)) return;
		const took = Date.now() - this.thinking.since;
		this.thinking = took < MIN_THOUGHT_MS ? undefined : { took };
		if (this.thinking) this.thought.start(THOUGHT_MS, () => {
			this.thinking = undefined;
			if (this.isActive) this.update(true);
			else if (!this.turnTook.isRunning) this.show();
		});
	}

	private keepUpdating(): void {
		if (!this.isActive) return;
		this.stopUpdating();
		this.tick();
		this.countUp();
	}

	/** Also with nothing new to show, as /cc-spinner may have changed the colors. */
	private tick(): void {
		const { elapsed } = this, showsTime = this.thinking || this.tokens.total > 0 || elapsed > SHOW_TIME_AFTER_MS;
		// On the second, or as soon as the time is to be shown.
		const next = showsTime ? 1000 - elapsed % 1000 : Math.min(1000, SHOW_TIME_AFTER_MS + 1 - elapsed);
		this.refresh.start(Math.max(250, next), () => {
			this.update();
			if (this.isActive) this.tick();
		});
	}

	/** Moves the shown count to the total, one frame after the other. */
	private countUp(): void {
		if (this.count.isRunning || !this.isActive || this.shownTokens === this.tokens.total) return;
		const since = Date.now();
		this.count.start(TOKEN_FRAME_MS, () => {
			this.shownTokens = easeTokenCount(this.shownTokens, this.tokens.total, Date.now() - since);
			this.update();
			this.countUp();
		});
	}

	private resetTokens(): void {
		this.tokens.reset();
		this.count.stop();
		this.shownTokens = 0;
	}

	private stopUpdating(): void {
		for (const timer of [this.refresh, this.count, this.redraw]) timer.stop();
	}

	private stopTimers(): void {
		this.stopUpdating();
		this.thought.stop();
		this.turnTook.stop();
	}

	private clear(): void {
		this.stopTimers();
		this.requestedAt = this.turnAt = 0;
		this.thinking = undefined;
		this.resetTokens();
		this.show();
	}
}
