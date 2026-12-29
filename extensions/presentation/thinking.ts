import { AssistantMessageComponent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { brightenAnsi, padToWidth, RESET, stripAnsi, withoutColors } from "./ansi";
import { activeView, isAssistantMessageComponent, isSpacerComponent } from "./components";
import { palette } from "./palette";
import { CachedText } from "./text";
import { COMPONENT_PARENT, currentConfig, sessionConfig } from "../session/config";
import { streamKey, type MessageTiming } from "../session/messages";
import { getThinkingMode, withSettings } from "../session/scope";
import { formatDuration, formatThoughtDuration, formatWorkedDuration } from "../shared/duration";

const isThought = (block: any): boolean => block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim() !== "";
const isAnswer = (block: any): boolean => block?.type === "text" && typeof block.text === "string" && block.text.trim() !== "";
const isCall = (block: any): boolean => block?.type === "toolCall";

export const messageHasThinkingContent = (message: any): boolean => Array.isArray(message?.content) && message.content.some(isThought);

function isAssistantThinkingComplete(message: any): boolean {
	if (getThinkingDurationMetadata(message) !== undefined) return true;
	if (hasThinkingActiveMetadata(message)) return false;
	// Some providers send these while the message is still on its way. Without this check, live thinking would only be seen
	// if THINKING_ACTIVE_KEY was set before Pi draws the same event.
	if (message.stopReason === "pending" || message.stopReason === "deferred") return false;
	// Some providers send "stop" before the reasoning and in the middle of it, so while the message streams it says nothing.
	if (!isAssistantMessageStreaming(message) && typeof message.stopReason === "string" && message.stopReason) return true;
	if (!messageHasThinkingContent(message)) return true;
	const first = message.content.findIndex(isThought);
	return message.content.some((block: any, i: number) => i > first && (isAnswer(block) || isCall(block)));
}

export function isLiveThinkingMessage(message: any): boolean {
	return message?.role === "assistant" && !isAssistantThinkingComplete(message)
		&& (hasThinkingActiveMetadata(message) || messageHasThinkingContent(message));
}

/** Whether streaming thinking blocks toggle independently (every mode except `full`, where Pi shows them all). */
export function isLiveFoldableThinking(message: any): boolean {
	return getThinkingMode() !== "full" && isLiveThinkingMessage(message);
}

/** Whether a message that has ended shows nothing but thinking. */
function isThinkingOnly(component: any): boolean {
	if (!isAssistantMessageComponent(component)) return false;
	const { lastMessage: message, isStreaming } = component as any;
	return message?.role === "assistant" && messageHasThinkingContent(message) && !isStreaming && !hasThinkingActiveMetadata(message)
		&& !message.content.some((block: any) => isAnswer(block) || isCall(block));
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
		if (!isThinkingOnly(first)) continue;
		const rows: any[] = [first];
		let end = i;
		for (let j = i + 1; j < children.length; j++) {
			if (isSpacerComponent(children[j])) continue;
			if (!isThinkingOnly(children[j])) break;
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
			const hideThinking = rows[0].hideThinkingBlock;
			// Only inherit per-row visibility when the host's global hideThinkingBlock (Ctrl+T) has not toggled.
			const previousOverrides: Map<number, boolean> | undefined = cached
				? (cached.row.hideThinkingBlock === hideThinking ? cached.row.thinkingVisibilityOverrides : undefined)
				: (() => {
					const inherited = new Map<number, boolean>();
					let runOffset = 0;
					for (const sourceRow of rows) {
						const src: Map<number, boolean> | undefined = sourceRow.thinkingVisibilityOverrides;
						let localRuns = 0, inRun = false;
						for (const block of sourceRow.lastMessage?.content ?? []) {
							if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
								if (!inRun) { localRuns++; inRun = true; }
							} else if (block?.type !== "thinking") {
								inRun = false;
							}
						}
						if (src) for (const [k, v] of src) inherited.set(runOffset + k, v);
						runOffset += localRuns;
					}
					return inherited.size > 0 ? inherited : undefined;
				})();
			const row = new AssistantMessageComponent(message, hideThinking, rows[0].markdownTheme);
			if (previousOverrides && previousOverrides.size > 0) {
				const overrides: Map<number, boolean> = (row as any).thinkingVisibilityOverrides;
				for (const [k, v] of previousOverrides) overrides.set(k, v);
				// If the merged thought was opened, keep newly appended thinking blocks open too.
				if ([...previousOverrides.values()].every((v) => v === false)) {
					let runs = 0, inRun = false;
					for (const block of message.content) {
						if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
							if (!inRun) { runs++; inRun = true; }
						} else if (block?.type !== "thinking") {
							inRun = false;
						}
					}
					for (let k = 0; k < runs; k++) overrides.set(k, false);
				}
				row.updateContent(message);
			}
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
	return currentConfig()?.messages;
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

function pluralizeTurns(n: number): string {
	return `${n} turn${n === 1 ? "" : "s"}`;
}

/** One line in place of thinking that is not shown. */
export class HiddenThinkingSummary extends CachedText {
	/** Which run of thinking in the message it stands for. */
	readonly run: number;
	private readonly text: string;
	private hovered = false;

	constructor(text: string, run: number) {
		super();
		this.run = run;
		this.text = text;
	}

	setHovered(hovered: boolean): void {
		if (this.hovered === hovered) return;
		this.hovered = hovered;
		this.invalidate();
	}

	protected draw(width: number): string[] {
		const color = palette().WORKED_LINE_FG;
		// As far to the right as thinking that is shown, which has a ∴ there.
		return [padToWidth(`   ${this.hovered ? brightenAnsi(color) : color}${this.text}${RESET}`, width)];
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
	return isLiveThinkingMessage(message) ? "Thinking…" : `Thought for ${formatThoughtDuration(getMessageThinkingDurationMs(message))}`;
}

export function workedDurationText(ms: number, sessionTotalMs?: number, turns?: number): string {
	let text = `${palette().WORKED_LINE_FG}✻ Turn took ${formatWorkedDuration(ms)}`;
	if (typeof sessionTotalMs === "number" && typeof turns === "number" && turns > 0) {
		text += ` (Total time ${formatDuration(sessionTotalMs)} · ${pluralizeTurns(turns)})`;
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

/** The thought behind one "Thinking: " label. The model or an older version of this plugin may have written some already. */
export function prefixThinkingLine(text: string): string {
	// Behind the label, the marks of a heading would be text.
	const thought = withoutColors(text).replace(/^\s*(?:thinking:\s*)+/i, "").replace(/^\s*#{1,6}\s+/, "").trim();
	return thought ? `Thinking: ${thought}` : text;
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
	}));
	pi.on("message_end", ({ message }, ctx) => withSettings(ctx, () => {
		if (message.role === "assistant") {
			const legacyStart = (message as any)[WORKED_START_KEY];
			messageTiming()?.finishMessage(message, typeof legacyStart === "number" ? legacyStart : undefined);
			refreshThinkingChrome(streamKey(message));
		}
	}));
}

function refreshThinkingChrome(key: object): void {
	// Pi may have rendered the partial before delivering the timing event.
	const revisions = messageTiming()?.revisions;
	if (revisions) revisions.set(key, (revisions.get(key) ?? 0) + 1);
	activeView()?.requestRender?.();
}
