import type { Theme } from "@earendil-works/pi-coding-agent";
import { Spacer, Text, visibleWidth, type Markdown } from "@earendil-works/pi-tui";

import type { MessageRenderers } from "../host/message-render";
import { formatSubagentNotification, frameToolLikeLines, isSubagentNotificationMessage, renderSubagentNotificationLines } from "./agents";
import {
	clampLineWidth, copySkip, normalizeLeadingCheckGlyph, stripBackgroundAnsi, stripOsc133Zones,
	stripTransientMagicContextTags, TRANSPARENT_BG, trimAnsiRight,
} from "./ansi";
import { isMarkdownComponent, isSpacerComponent, isTextComponent } from "./components";
import { copySafeMarkdownTheme, DottedParagraph, ThinkingParagraph } from "./markdown";
import { chromeAnsi, palette, renderTheme } from "./palette";
import { applyTerminalCopyZones, LineCache } from "./text";
import { rgbBgAnsi, rgbToHex, terminalDefaultColors, themeTokenRgb } from "./theme-colors";
import {
	hasWorkedDurationLine, HiddenThinkingSummary, hiddenThinkingSummaryForMessage, hidesSupersededThinking,
	isLiveThinkingMessage, messageTiming, workedDurationText, workedMetadataForMessage,
} from "./thinking";
import { streamKey } from "../session/messages";
import { backgroundMode, getThinkingMode, inView, isFullscreen, thinkingPreviewLines } from "../session/scope";

// Rendered-output cache for assistant/user/custom message components.
// Keyed by (width, branch visual epoch, tool background mode). The epoch changes on
// theme and /cc-theme rebinds; the mode is included because subagent
// (custom-message) framing follows `backgroundMode()` via frameToolLikeLines. This avoids
// re-running the per-line ANSI stripping (applyTerminalCopyZones, normalizeLeadingCheckGlyph,
// border boxing) on every scroll/expand re-render — the dominant CPU cost on long chats,
// scaling linearly with chat length.
// Correctness:
//  - UserMessageComponent content is immutable after construction, so output is deterministic
//    given (width, epoch, mode).
//  - Assistant messages replace their child array on updateContent().
//  - Default custom messages replace the Markdown child on rebuild; custom renderers may be dynamic.
// The returned arrays are only ever spread-copied by Container.render (never mutated in place),
// so sharing the cached array reference across renders is safe.
const MESSAGE_RENDER_CACHE = Symbol.for("pi-claude-style-tools:message-render-cache");

function messageRenderCacheHit(thisArg: any, width: number): string[] | null {
	const cache = thisArg?.[MESSAGE_RENDER_CACHE];
	if (
		cache
		&& cache.width === width
		&& cache.epoch === palette().epoch
		&& cache.mode === backgroundMode()
		&& cache.fullscreen === isFullscreen()
		&& Array.isArray(cache.lines)
	) {
		return cache.lines;
	}
	return null;
}

function storeMessageRenderCache(thisArg: any, width: number, lines: string[]): string[] {
	if (thisArg && typeof thisArg === "object") {
		thisArg[MESSAGE_RENDER_CACHE] = {
			width,
			epoch: palette().epoch,
			mode: backgroundMode(),
			fullscreen: isFullscreen(),
			lines,
		};
	}
	return lines;
}

export function clearMessageRenderCache(thisArg: any): void {
	if (thisArg && typeof thisArg === "object") thisArg[MESSAGE_RENDER_CACHE] = undefined;
}

export const renderCustomMessage: MessageRenderers["custom"] = function (original, width, config) {
	return inView(config, () => {
		const host = this as any;
		const child = !host.customComponent && host.box?.children?.at(-1);
		const cacheKey = isMarkdownComponent(child) ? child : undefined;
		const cached = messageRenderCacheHit(cacheKey, width);
		if (cached) return cached;

		const changed = new Map<any, string>();
		let lines: ReturnType<typeof original>;
		try {
			visitMarkdownDescendants(this, (md) => {
				const text = (md as any).text;
				if (typeof text !== "string") return;
				const stripped = stripTransientMagicContextTags(text);
				if (stripped === text) return;
				changed.set(md, text);
				(md as any).text = stripped;
				md.invalidate();
			});
			lines = original.call(this, width);
		} finally {
			for (const [md, text] of changed) {
				md.text = text;
				md.invalidate();
			}
		}
		const details = host.message?.details;
		const result = isSubagentNotificationMessage(host.message)
			? details && typeof details === "object" && typeof details.description === "string"
				? frameToolLikeLines(renderSubagentNotificationLines(details, host._expanded === true, Math.max(1, width), renderTheme() as Theme), width)
				: formatSubagentNotification([...lines], width)
			: lines.map(normalizeLeadingCheckGlyph);
		return storeMessageRenderCache(cacheKey, width, result);
	});
};

function cleanUserMessageLine(line: string): string {
	return `${TRANSPARENT_BG}${trimAnsiRight(stripBackgroundAnsi(stripOsc133Zones(line)))}${TRANSPARENT_BG}`;
}

// Past prompts: one band in the theme's userMessageBg, with ❯ where tool rows put their ●
// (column 1) and the text where tool labels start (column 3).
const USER_PROMPT_MARK = "❯";
export const USER_MESSAGE_PAD = 3;

/** Background escape for the prompt band, or "" when the theme has no distinct userMessageBg. */
function userMessageBandAnsi(): string {
	const theme = renderTheme();
	const band = themeTokenRgb(theme, "userMessageBg");
	const terminal = terminalDefaultColors(theme)?.background;
	if (!band || (terminal && rgbToHex(band) === rgbToHex(terminal))) return "";
	return rgbBgAnsi(theme, band);
}

export function markUserPromptLine(line: string, copyMarked = false): string {
	const mark = `${chromeAnsi(renderTheme(), "outline")}${USER_PROMPT_MARK}\x1b[39m`;
	return line.replace(/^((?:\x1b\[[0-9;]*m)*) {3}/, (_match, esc: string) => (
		copyMarked ? `${esc}${copySkip(` ${mark} `)}` : `${esc} ${mark} `
	));
}

/** Leave a past prompt's 3-column pad out of fullscreen copies. */
function copySkipUserPad(line: string): string {
	return line.replace(/^((?:\x1b\[[0-9;]*m)*) {3}/, (_match, esc: string) => `${esc}${copySkip("   ")}`);
}

/** Paint a full-width band behind a line, surviving resets inside it. */
function withUserBand(line: string, width: number, band: string): string {
	const content = clampLineWidth(line, width);
	if (!band) return content;
	const pad = " ".repeat(Math.max(0, width - visibleWidth(content)));
	return `${band}${content.replace(/\x1b\[0?m|\x1b\[49m/g, (reset) => reset + band)}${pad}${TRANSPARENT_BG}`;
}

function visitMarkdownDescendants(root: unknown, visit: (md: InstanceType<typeof Markdown>) => void): void {
	if (!root || typeof root !== "object") return;
	const node = root as { children?: unknown[] };
	for (const child of node.children ?? []) {
		if (isMarkdownComponent(child)) visit(child);
		else visitMarkdownDescendants(child, visit);
	}
}

export const renderUserMessage: MessageRenderers["user"] = function (original, width, config) {
	return inView(config, () => {
		// Both supported hosts rebuild a single Markdown child when outputPad changes.
		// Cache on that child, not the message, so rebuilding needs no prototype hook.
		const child = this.children[0];
		if (this.children.length !== 1 || !isMarkdownComponent(child)) return original.call(this, width);
		const cached = messageRenderCacheHit(child, width);
		if (cached) return cached;

		const md = child as any;
		const { text, paddingX, theme, defaultTextStyle } = md;
		if (typeof text !== "string" || typeof paddingX !== "number" || !theme) return original.call(this, width);
		let lines: ReturnType<typeof original>;
		const safeWidth = Math.max(1, width);
		try {
			md.paddingX = Math.max(paddingX, USER_MESSAGE_PAD);
			md.text = stripTransientMagicContextTags(text);
			md.theme = copySafeMarkdownTheme(theme);
			md.defaultTextStyle = { ...defaultTextStyle, bgColor: undefined };
			child.invalidate();
			lines = original.call(this, safeWidth);
		} finally {
			// A detached prompt may immediately be drawn by Pi without the extension.
			Object.assign(md, { text, paddingX, theme, defaultTextStyle });
			child.invalidate();
		}
		if (!lines.length) return lines;
		const body = (lines.length > 2 ? lines.slice(1, -1) : lines).map(cleanUserMessageLine);
		const band = userMessageBandAnsi();
		const rendered = body.map((line, index) => withUserBand(
			index === 0 ? markUserPromptLine(line, true) : copySkipUserPad(line), safeWidth, band,
		));
		return storeMessageRenderCache(child, width, applyTerminalCopyZones(rendered));
	});
};

// Both hosts replace contentContainer.children on every update, including
// invalidate and Ctrl+T. Keep Pi's Markdown slots and MouseRegions untouched.
export const assistantViews = new WeakMap<object, { epoch: number; revision?: number; columns?: number; children: any[] }>();
/** The thinking under the mouse. */
export const THINKING_HOVER_KEY = Symbol.for("pi-claude-style-tools:thinking-hover");

type Paragraph = DottedParagraph | ThinkingParagraph;

/** What a message keeps from one drawing to the next while it streams. Its last drawing starts afresh. */
class MessageStream {
	readonly epoch: number;
	readonly columns: number | undefined;
	readonly lines = new LineCache();
	private last = new Map<unknown, Paragraph>();
	private now = new Map<unknown, Paragraph>();

	constructor(epoch: number, columns: number | undefined) {
		this.epoch = epoch;
		this.columns = columns;
	}

	/** Another drawing begins. */
	next(): void {
		this.lines.next();
		this.last = this.now;
		this.now = new Map();
	}

	/** The paragraph that the last drawing had in this place, with its text brought up to date, or else a new one. `run`: of thinking. */
	paragraph<T extends Paragraph>(slot: unknown, text: string, run: number | undefined, make: () => T): T {
		const old = this.last.get(slot) as T | undefined;
		const reused = old && (old as { run?: number }).run === run ? old : undefined;
		reused?.setText(text);
		const paragraph = reused ?? make();
		this.now.set(slot, paragraph);
		return paragraph;
	}
}

const streams = new WeakMap<object, MessageStream>();

export const releaseAssistantMessage: MessageRenderers["release"] = function () {
	streams.delete(this);
	(this as any)[THINKING_HOVER_KEY] = undefined;
};

function nextStreamDrawing(host: any): MessageStream | undefined {
	// Also here: another extension may have put Pi's own updateContent back.
	if (!host.isStreaming) {
		streams.delete(host);
		return undefined;
	}
	const { epoch } = palette(), { columns } = process.stdout;
	let stream = streams.get(host);
	if (stream?.epoch !== epoch || stream.columns !== columns) streams.set(host, stream = new MessageStream(epoch, columns));
	stream.next();
	return stream;
}

/** The text of each run of thinking blocks, as Pi joins them. */
function thinkingRuns(content: any[]): string[] {
	const runs: string[][] = [[]];
	for (const block of content) {
		if (block.type !== "thinking") runs.push([]);
		else if (block.thinking.trim()) runs.at(-1)!.push(block.thinking.trim());
	}
	return runs.filter((run) => run.length).map((run) => run.join("\n\n"));
}

/**
 * The "Turn took" line, once the stream has truly closed. `stopReason === "stop"` alone does not say so: providers may
 * start a live message with it. The duration is stamped by `message_end`, after the last stream event. It is a TUI child,
 * so that its ANSI never enters message content or saved sessions.
 */
function workedLine(message: any): any[] {
	const worked = workedMetadataForMessage(message);
	if (typeof worked?.duration !== "number" || message.stopReason !== "stop" || hasWorkedDurationLine(message)) return [];
	if (!message.content.some((block: any) => block?.type === "text" && typeof block.text === "string" && block.text.trim())) return [];
	const timing = messageTiming();
	const sessionTotal = worked.sessionTotal ?? (timing?.sessionStart === undefined ? undefined : Date.now() - timing.sessionStart);
	return [new Spacer(1), new Text(workedDurationText(worked.duration, sessionTotal, worked.turns ?? timing?.turns), 1, 0)];
}

function assistantChildren(host: any, message: any, source: any[]) {
	const children: any[] = [];
	const stream = nextStreamDrawing(host);
	const paragraph = <T extends Paragraph>(slot: unknown, text: string, run: number | undefined, make: () => T): T =>
		stream ? stream.paragraph(slot, text, run, make) : make();
	const hide = hidesSupersededThinking(host, message);
	const live = getThinkingMode() !== "full" && isLiveThinkingMessage(message);
	const runs = live ? thinkingRuns(message.content) : [];
	let summarized = false;
	let run = 0;
	for (const child of source) {
		const inner = child.child ?? child;
		if (child.child && (isMarkdownComponent(inner) || isTextComponent(inner))) {
			const index = run++;
			if (hide) {
				if (isSpacerComponent(children.at(-1))) children.pop();
				continue;
			}
			const expanded = isMarkdownComponent(inner) || (live && host.thinkingVisibilityOverrides?.get(index) !== true);
			if (expanded) {
				const text = isMarkdownComponent(inner) ? (inner as any).text : runs[index];
				// Pi 1.10 and later keep a Markdown for each text; ours is kept with it. Thinking that Pi hides has none, only its place.
				const thinking = paragraph(isMarkdownComponent(inner) ? inner : index, text, index,
					() => new ThinkingParagraph(text, index, host.markdownTheme, (inner as any).options, stream?.lines));
				// Pi has a Markdown for it when all of it is to be seen.
				thinking.setPreview(isMarkdownComponent(inner) ? 0 : thinkingPreviewLines());
				children.push(thinking);
			} else if (!summarized || live) {
				// While it streams each closed one opens again on its own; afterwards one row stands for all.
				children.push(new HiddenThinkingSummary(hiddenThinkingSummaryForMessage(message), index));
				summarized = true;
			}
		} else if (isMarkdownComponent(child)) {
			const { text, options } = child as any;
			children.push(paragraph(child, text, undefined, () => new DottedParagraph(text, host.markdownTheme, options, stream?.lines)));
		} else {
			children.push(child);
		}
	}
	children.push(...workedLine(message));
	return children;
}

export const renderAssistantMessage: MessageRenderers["assistant"] = function (original, width, config) {
	return inView(config, () => {
		const host = this as any;
		const container = host.contentContainer;
		const source = container?.children;
		if (!Array.isArray(source) || !Array.isArray(host.lastMessage?.content)) return original.call(this, width);
		let view = assistantViews.get(source);
		const revision = config.messages?.revisions.get(streamKey(host.lastMessage));
		const { columns } = process.stdout;
		if (!view || view.epoch !== palette().epoch || view.revision !== revision || view.columns !== columns) {
			view = { epoch: palette().epoch, revision, columns, children: assistantChildren(host, host.lastMessage, source) };
			assistantViews.set(source, view);
		}
		const cached = messageRenderCacheHit(view, width);
		if (cached) return cached;
		const { mouseLayout, childLines } = container;
		try {
			container.children = view.children;
			const lines = original.call(this, width);
			if (!lines.length) return lines;
			return storeMessageRenderCache(view, width, host.hasToolCalls ? [...lines] : applyTerminalCopyZones([...lines], streams.get(host)?.lines));
		} finally {
			container.children = source;
			container.mouseLayout = mouseLayout;
			container.childLines = childLines;
		}
	});
};
