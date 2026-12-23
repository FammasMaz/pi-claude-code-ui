import { AssistantMessageComponent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ANSI_PRESENT_RE, ANSI_RE, brightenAnsi, padToWidth, RESET, stripAnsi } from "./ansi";
import { activeView, isSpacerComponent } from "./components";
import { applyThemePaletteIfNeeded, palette } from "./palette";
import { COMPONENT_PARENT, configs, sessionConfig } from "../session/config";
import { streamKey, type MessageTiming } from "../session/messages";
import { getThinkingMode, withSettings } from "../session/scope";

function isAssistantThinkingComplete(message: any): boolean {
	if (!message || message.role !== "assistant") return false;
	if (getThinkingDurationMetadata(message) !== undefined) return true;
	if (hasThinkingActiveMetadata(message)) return false;
	// Providers keep stopReason "pending" for the whole stream ("deferred" while
	// a deferred call is unresolved); both are in-flight sentinels, never
	// completion signals. Without this, live-thinking detection would depend on
	// THINKING_ACTIVE_KEY being stamped before the UI renders the same event.
	if (message.stopReason === "pending" || message.stopReason === "deferred") return false;
	// Some OpenAI-compatible proxies send `finish_reason: "stop"` on empty
	// chunks before (and between) reasoning and content, so pi-ai sets a final
	// stopReason while the stream is still running. Mid-stream, stopReason is
	// not a completion signal; fall through to the block structure instead.
	if (!isAssistantMessageStreaming(message) && typeof message.stopReason === "string" && message.stopReason.length > 0) return true;
	if (Array.isArray(message.content)) {
		let sawThinking = false;
		for (const block of message.content) {
			if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
				sawThinking = true;
			} else if (sawThinking && (
				(block?.type === "text" && typeof block.text === "string" && block.text.trim()) ||
				block?.type === "toolCall"
			)) {
				return true;
			}
		}
		if (sawThinking) return false;
	}
	return true;
}

export function isLiveThinkingMessage(message: any): boolean {
	if (!message || message.role !== "assistant") return false;
	if (isAssistantThinkingComplete(message)) return false;
	if (hasThinkingActiveMetadata(message)) return true;
	if (Array.isArray(message.content)) {
		return message.content.some((b: any) => b?.type === "thinking" && typeof b?.thinking === "string" && b.thinking.trim());
	}
	return false;
}

function isThinkingOnlyAssistantComponent(comp: unknown): comp is InstanceType<typeof AssistantMessageComponent> {
	if (!comp || ((comp as any).constructor?.name !== "AssistantMessageComponent" && !(comp instanceof AssistantMessageComponent))) {
		return false;
	}
	const msg = (comp as any).lastMessage;
	if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
	const hasThinking = msg.content.some((c: any) => c?.type === "thinking" && typeof c?.thinking === "string" && c.thinking.trim());
	if (!hasThinking) return false;
	const hasText = msg.content.some((c: any) => c?.type === "text" && typeof c?.text === "string" && c.text.trim());
	if (hasText) return false;
	const hasToolCalls = msg.content.some((c: any) => c?.type === "toolCall");
	if (hasToolCalls) return false;
	if ((comp as any).isStreaming === true || hasThinkingActiveMetadata(msg)) return false;
	return true;
}

// The native transcript is also used for resume, removal and redraw after
// unload. Merge adjacent completed thoughts only in the frame passed to Pi.
const mergedThoughts = new WeakMap<object, { sources: object[]; row: any }>();
export function projectedThoughts(parent: any): any[] | undefined {
	const children = parent.children;
	if (children.length < 2 || getThinkingMode() === "latest") return;
	let projected: any[] | undefined;
	let start = 0;
	for (let i = 0; i < children.length - 1; i++) {
		const first = children[i];
		if (!isThinkingOnlyAssistantComponent(first)) continue;
		const rows: any[] = [first];
		let end = i;
		for (let j = i + 1; j < children.length; j++) {
			if (isSpacerComponent(children[j])) continue;
			if (!isThinkingOnlyAssistantComponent(children[j])) break;
			rows.push(children[j]);
			end = j;
		}
		if (end === i) continue;
		const sources = rows.map(row => row.contentContainer.children);
		let cached = mergedThoughts.get(first);
		if (!cached || sources.length !== cached.sources.length || sources.some((source, k) => source !== cached!.sources[k])) {
			const message = {
				...rows[0].lastMessage,
				content: rows.flatMap(row => row.lastMessage.content),
				[THINKING_DURATION_KEY]: rows.reduce((total, row) => total + getMessageThinkingDurationMs(row.lastMessage), 0),
			};
			const row = new AssistantMessageComponent(message, rows[0].hideThinkingBlock, rows[0].markdownTheme);
			cached = { sources, row };
			mergedThoughts.set(first, cached);
		}
		cached.row[COMPONENT_PARENT] = parent;
		projected ??= [];
		projected.push(...children.slice(start, i), cached.row);
		start = end + 1;
		i = end;
	}
	return projected?.concat(children.slice(start));
}

// thinkingMode "latest": only the latest assistant message keeps its thinking. When a new one
// arrives, the earlier ones are marked superseded and re-render without their thinking blocks.
// A message left with nothing to show no longer separates tool rows (isIgnorableToolSeparator),
// so the rows around it merge into one group.
export const SUPERSEDED_KEY = Symbol.for("pi-claude-style-tools:superseded-assistant");

export function hidesSupersededThinking(component: any, message: any): boolean {
	return getThinkingMode() === "latest" && component?.[SUPERSEDED_KEY] === true && messageHasThinkingContent(message);
}

const WORKED_DURATION_KEY = "_piClaudeStyleWorkedDurationMs";
const WORKED_START_KEY = "_piClaudeStyleWorkedStartMs";
const WORKED_SESSION_TOTAL_KEY = "_piClaudeStyleWorkedSessionTotalMs";
const WORKED_TURNS_KEY = "_piClaudeStyleWorkedTurns";
const WORKED_DURATION_MARKER = "Turn took";
const THINKING_DURATION_KEY = "_piClaudeStyleThinkingDurationMs";
const THINKING_ACTIVE_KEY = "_piClaudeStyleThinkingActive";
const MAX_REASONABLE_THINKING_DURATION_MS = 24 * 60 * 60 * 1000;

export function messageTiming(): MessageTiming | undefined {
	return configs().scope.getStore()?.config.messages;
}

function isAssistantMessageStreaming(message: any): boolean {
	return messageTiming()?.streaming(streamKey(message)) === true;
}

function getThinkingDurationMetadata(message: any): number | undefined {
	if (!message || typeof message !== "object") return undefined;
	const stored = messageTiming()?.thoughts.get(streamKey(message)) ?? message[THINKING_DURATION_KEY];
	return typeof stored === "number"
		&& Number.isFinite(stored)
		&& stored > 0
		&& stored <= MAX_REASONABLE_THINKING_DURATION_MS
		? stored
		: undefined;
}

function hasThinkingActiveMetadata(message: any): boolean {
	return !!message
		&& typeof message === "object"
		&& (messageTiming()?.thinking(streamKey(message)) || message[THINKING_ACTIVE_KEY] === true);
}

export function workedMetadataForMessage(message: any): { duration: number; sessionTotal?: number; turns?: number } | undefined {
	if (!message || typeof message !== "object") return undefined;
	const metadata = messageTiming()?.worked.get(message);
	if (metadata) return metadata;
	const duration = message[WORKED_DURATION_KEY];
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return undefined;
	const sessionTotal = message[WORKED_SESSION_TOTAL_KEY];
	const turns = message[WORKED_TURNS_KEY];
	return {
		duration,
		sessionTotal: typeof sessionTotal === "number" ? sessionTotal : undefined,
		turns: typeof turns === "number" ? turns : undefined,
	};
}

export function formatWorkedDuration(ms: number): string {
	const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
	if (safeMs < 60_000) {
		return `${Math.max(0, Math.floor(safeMs / 1000))}s`;
	}
	let days = Math.floor(safeMs / 86_400_000);
	let hours = Math.floor((safeMs % 86_400_000) / 3_600_000);
	let minutes = Math.floor((safeMs % 3_600_000) / 60_000);
	let seconds = Math.round((safeMs % 60_000) / 1000);
	if (seconds === 60) {
		seconds = 0;
		minutes++;
	}
	if (minutes === 60) {
		minutes = 0;
		hours++;
	}
	if (hours === 24) {
		hours = 0;
		days++;
	}
	if (days > 0) return `${days}d ${hours}h ${minutes}m`;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	return `${minutes}m ${seconds}s`;
}

function formatThoughtDuration(ms: number): string {
	const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
	if (safeMs < 60_000) return `${Math.max(1, Math.round(safeMs / 1000))}s`;
	return formatWorkedDuration(safeMs);
}

/** Session-total duration: seconds are always shown; minutes and hours are
 *  added only once the session has actually lasted that long.
 *  e.g. 45s, 12m 30s, 1h 12m 30s. */
function formatSessionTotal(ms: number): string {
	const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
	const totalSeconds = Math.floor(safeMs / 1000);
	const seconds = totalSeconds % 60;
	const totalMinutes = Math.floor(totalSeconds / 60);
	const minutes = totalMinutes % 60;
	const hours = Math.floor(totalMinutes / 60);
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	if (totalMinutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

function pluralizeTurns(n: number): string {
	return `${n} turn${n === 1 ? "" : "s"}`;
}

function thinkingSummaryStyledText(body: string, hovered = false): string {
	// Preserve the visible thinking text column while omitting ∴ when collapsed.
	const color = hovered ? brightenAnsi(palette().WORKED_LINE_FG) : palette().WORKED_LINE_FG;
	return `   ${color}${body}${RESET}`;
}

function thinkingActiveSummaryText(): string {
	return thinkingSummaryStyledText("Thinking…");
}

function thoughtDurationSummaryText(ms: number): string {
	return thinkingSummaryStyledText(`Thought for ${formatThoughtDuration(ms)}`);
}

/** Single-line hidden thinking row — no Text paddingX or thinking symbol. */
export class HiddenThinkingSummary {
	private body: string;
	private hovered = false;
	private cachedWidth?: number;
	private cachedHovered?: boolean;
	private cachedLines?: string[];

	readonly run: number;

	constructor(body: string, run: number) {
		this.run = run;
		this.body = stripAnsi(body).trim();
	}



	setHovered(hovered: boolean): void {
		if (this.hovered === hovered) return;
		this.hovered = hovered;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedHovered = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width && this.cachedHovered === this.hovered) return this.cachedLines;
		const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		if (safeWidth <= 0) {
			this.cachedWidth = width;
			this.cachedHovered = this.hovered;
			this.cachedLines = [""];
			return this.cachedLines;
		}
		const line = padToWidth(thinkingSummaryStyledText(this.body, this.hovered), safeWidth);
		this.cachedWidth = width;
		this.cachedHovered = this.hovered;
		this.cachedLines = [line];
		return this.cachedLines;
	}
}

function getMessageThinkingDurationMs(message: any): number {
	const stored = getThinkingDurationMetadata(message);
	if (stored !== undefined) return stored;
	let totalChars = 0;
	if (Array.isArray(message?.content)) {
		for (const block of message.content) {
			if (block?.type === "thinking" && typeof block.thinking === "string") {
				totalChars += block.thinking.length;
			}
		}
	}
	return Math.max(1000, Math.round((totalChars / 150) * 1000));
}

export function hiddenThinkingSummaryForMessage(message: any): string {
	if (message && !isAssistantThinkingComplete(message) && isLiveThinkingMessage(message)) {
		return thinkingActiveSummaryText();
	}
	const durationMs = getMessageThinkingDurationMs(message);
	return thoughtDurationSummaryText(durationMs);
}

export function messageHasThinkingContent(message: any): boolean {
	return Array.isArray(message?.content)
		&& message.content.some((block: any) => block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim());
}

export function workedDurationText(ms: number, sessionTotalMs?: number, turns?: number): string {
	let text = `${palette().WORKED_LINE_FG}✻ Turn took ${formatWorkedDuration(ms)}`;
	if (typeof sessionTotalMs === "number" && typeof turns === "number" && turns > 0) {
		text += ` (Total time ${formatSessionTotal(sessionTotalMs)} · ${pluralizeTurns(turns)})`;
	}
	return `${text}${RESET}`;
}

function isWorkedDurationLine(line: string): boolean {
	return line.includes(WORKED_DURATION_MARKER) && /^✻ Turn took [^\r\n]+$/.test(stripAnsi(line).trim());
}

export function hasWorkedDurationLine(message: any): boolean {
	if (!Array.isArray(message?.content)) return false;
	return message.content.some((block: any) => {
		if (block?.type !== "text" || typeof block.text !== "string" || !block.text.includes(WORKED_DURATION_MARKER)) return false;
		return block.text.split(/\r?\n/).some(isWorkedDurationLine);
	});
}

function stripThinkingPresentationArtifacts(text: string): string {
	if (!ANSI_PRESENT_RE.test(text) && !/^\s*thinking:\s*/i.test(text)) return text;
	let current = ANSI_PRESENT_RE.test(text) ? text.replace(ANSI_RE, "") : text;
	while (true) {
		const next = current.replace(/^(?:thinking:\s*)+/i, "").trimStart();
		if (next === current) return current;
		current = next;
	}
}

export function prefixThinkingLine(text: string): string {
	if (!ANSI_PRESENT_RE.test(text) && text.startsWith("Thinking: ") && !/^Thinking:\s*thinking:\s*/i.test(text)) {
		return text;
	}
	const normalized = stripThinkingPresentationArtifacts(text).trim();
	if (!normalized) return text;
	return `Thinking: ${normalized}`;
}

export function registerThinkingLabels(pi: ExtensionAPI): void {
	const begin = (_: unknown, ctx: ExtensionContext) => sessionConfig(ctx.sessionManager)?.messages?.begin();
	pi.on("before_agent_start", begin);
	pi.on("agent_start", begin);
	pi.on("agent_end", (_, ctx) => sessionConfig(ctx.sessionManager)?.messages?.end());
	pi.on("context", (event, ctx) => sessionConfig(ctx.sessionManager)?.messages?.seed(event.messages));
	pi.on("message_start", ({ message }, ctx) => {
		const timing = sessionConfig(ctx.sessionManager)?.messages;
		if (message.role === "user") timing?.begin();
		if (message.role === "assistant") timing?.startMessage(streamKey(message));
	});
	pi.on("message_update", (event, ctx) => withSettings(ctx, () => {
		const timing = messageTiming();
		if (timing && event.message.role === "assistant") {
			const key = streamKey(event.message);
			const type = event.assistantMessageEvent.type;
			// Providers may go straight from reasoning to text or a tool call.
			const fallback = timing.thinking(key) && (type === "text_start" || type === "text_delta" || type === "toolcall_start" || type === "toolcall_end");
			if (type === "thinking_start" || type === "thinking_end" || fallback) {
				if (type === "thinking_start") timing.startThinking(key);
				else timing.finishThinking(key);
				refreshThinkingChrome(key);
			}
		}
		applyThemePaletteIfNeeded(ctx.ui?.theme);
	}));
	pi.on("message_end", ({ message }, ctx) => withSettings(ctx, () => {
		if (message.role === "assistant") {
			const legacyStart = (message as any)[WORKED_START_KEY];
			messageTiming()?.finishMessage(message, typeof legacyStart === "number" ? legacyStart : undefined);
			refreshThinkingChrome(streamKey(message));
		}
		applyThemePaletteIfNeeded(ctx.ui?.theme);
	}));
}

function refreshThinkingChrome(key: object): void {
	// Pi may have rendered the partial before delivering the timing event.
	const revisions = messageTiming()?.revisions;
	if (revisions) revisions.set(key, (revisions.get(key) ?? 0) + 1);
	activeView()?.requestRender?.();
}
