import { keyHint, keyText, rawKeyHint, type Theme, type ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component, Text } from "@earendil-works/pi-tui";

import { CLIP_MARK, coloredText, stripForegroundAnsi, TRAILING_MARK, TRANSPARENT_RESET, withoutControls, WRAP_MARK } from "./ansi";
import { isExport, redrawFor } from "./components";
import { currentToolBranchAnsi, palette, renderTheme, safeFgAnsi } from "./palette";
import type { RowContext, RowState } from "./row-state";
import { makeText } from "./text";
import { configs } from "../session/config";
import { collapsedPreviewCount, extraDetail, liveToolPreviewEnabled, liveToolPreviewLimit, previewLimit, type OutputMode } from "../session/scope";
import { formatCallDuration } from "../shared/duration";

export type ToolStatus = "idle" | "pending" | "success" | "error";

/** How one kind of tool draws its call and its result. */
export interface RowRenderers {
	renderCall(args: any, theme: Theme, ctx: RowContext): Component;
	renderResult(result: any, options: ToolRenderResultOptions, theme: Theme, ctx: RowContext): Component;
}

export const TOOL_RUN = Symbol.for("pi-claude-code-ui:tool-run");

// As in Claude Code, the dot of a running call comes and goes; it never turns into a hollow ○.
const STATUS_DOT_FILLED = "●";
export const STATUS_DOT_BOLD = "\x1b[1m";
// The dot of a running agent shrinks and grows. Glyphs of one cell only: ⬤ often takes two and moves the title.
const AGENT_BREATHE_GLYPHS = ["●", "•", "·", " ", "·", "•"] as const;

/** What became of one step of a call, such as a call from codemode or an agent. */
export function stepIcon(status: string | undefined, theme: Theme): string {
	return themeStatusDot(theme, status === "ok" ? "success" : status === "error" ? "error" : "muted") + "\x1b[22m";
}

export function paintStatusDot(colorAnsi: string): string {
	return `${colorAnsi}${STATUS_DOT_BOLD}${STATUS_DOT_FILLED}${TRANSPARENT_RESET}`;
}

function themeStatusDot(theme: Theme, colorKey: "success" | "error" | "dim" | "muted"): string {
	return theme.fg(colorKey, `${STATUS_DOT_BOLD}${STATUS_DOT_FILLED}`);
}

function agentBreatheGlyph(): string {
	const glyph = AGENT_BREATHE_GLYPHS[(animation()?.phase ?? 0) % AGENT_BREATHE_GLYPHS.length];
	return glyph === STATUS_DOT_FILLED ? `${STATUS_DOT_BOLD}${glyph}` : glyph;
}

export function paintAgentBreatheDot(colorAnsi: string): string {
	const glyph = agentBreatheGlyph();
	return glyph === " " ? glyph : `${colorAnsi}${glyph}${TRANSPARENT_RESET}`;
}

function agentBreatheDot(theme: Theme): string {
	const glyph = agentBreatheGlyph();
	return glyph === " " ? glyph : theme.fg("success", glyph);
}

function configuredKeyHint(binding: Parameters<typeof keyText>[0], fallbackKey: string, description: string): string {
	try {
		if (keyText(binding).trim()) return keyHint(binding, description);
	} catch { /* fall back below */ }
	return rawKeyHint(fallbackKey, description);
}

const deepExpandKeyHint = (): string => rawKeyHint("ctrl+shift+o", extraDetail() ? "less detail" : "more detail");

function detailHintParts(expanded: boolean, hasMore: boolean): string[] {
	if (!expanded) return [configuredKeyHint("app.tools.expand", "ctrl+o", "to toggle")];
	const parts = [configuredKeyHint("app.tools.expand", "ctrl+o", "to collapse")];
	if (hasMore || extraDetail()) parts.push(deepExpandKeyHint());
	return parts;
}

/** " (ctrl+o to toggle)", or " (ctrl+o to collapse • ctrl+shift+o more detail)" when expanded. */
export function toolOutputDetailHint(expanded: boolean, hasMore = false): string {
	const dim = safeFgAnsi(renderTheme(), "dim") ?? palette().FG_DIM;
	const paren = (glyph: string) => `${dim}${glyph}\x1b[39m`;
	return ` ${paren("(")}${detailHintParts(expanded, hasMore).join(paren(" • "))}${paren(")")}`;
}

/** " • ctrl+o to toggle", for text that is already in parentheses ("… (12 more lines • …)"). */
export function inlineDetailHint(expanded: boolean, hasMore = false): string {
	return detailHintParts(expanded, hasMore).map((part) => ` • ${part}`).join("");
}

// ---------------------------------------------------------------------------
// Header — name, summary and status dot
// ---------------------------------------------------------------------------

/** `summaryColor`: accent for literal values (commands, paths), text for plain-English labels. */
export function toolHeader(tool: string, summary: string, theme: Theme, prefix = "", trailing = "", summaryColor: "accent" | "text" = "accent"): string {
	const label = theme.fg("toolTitle", theme.bold(tool));
	const body = summary
		? `${label} ${WRAP_MARK}${theme.fg(summaryColor, summary)}`
		: label;
	return `${prefix}${body}${trailing}`;
}

/** The header of an ordinary call: its dot, name and summary, and how many lines it has printed so far. */
export function callHeader(label: string, summary: string, theme: Theme, ctx: RowContext, trailing = liveLineCountTrailing(ctx, theme)): string {
	syncToolCallStatus(ctx);
	return toolHeader(label, summary, theme, toolStatusDot(ctx, theme), trailing);
}

const liveLineCount = (ctx: RowContext): number => ctx.isPartial ? ctx.state._liveLineCount ?? 0 : 0;

export function liveLineCountTrailing(ctx: RowContext, theme: Theme): string {
	const count = liveLineCount(ctx);
	return count > 0 ? ` ${theme.fg("muted", `(${lineCountLabel(count)})`)}` : "";
}

/** For the calls whose header shows a time. Call it after the status is known. */
export function syncCallTime(ctx: RowContext, isPartial = true): void {
	const { state } = ctx;
	if (state._toolStatus === "pending" && state._startedAtMs === undefined) {
		state._startedAtMs = Date.now();
		delete state._endedAtMs;
	}
	if (state._startedAtMs !== undefined && (!isPartial || ctx.isError)) state._endedAtMs ??= Date.now();
}

/** At the end of the row: how many lines a running call has printed, and how long it takes or took. */
export function callTimeTrailing(ctx: RowContext, theme: Theme): string {
	const parts: string[] = [], count = liveLineCount(ctx);
	if (count > 0) parts.push(lineCountLabel(count));
	const { _startedAtMs: startedAt, _endedAtMs: endedAt, _wallTimeMs: wallTime } = ctx.state;
	// Pi 1.1 saves the time with the result: a restored row has no other. Before that only codemode wrote it into its text.
	const saved = typeof ctx.durationMs === "number" ? ctx.durationMs : undefined;
	const ms = saved ?? (startedAt === undefined ? wallTime : (endedAt ?? Date.now()) - startedAt);
	if (ms !== undefined) parts.push(formatCallDuration(ms));
	return parts.length > 0 ? `${TRAILING_MARK}${theme.fg("muted", parts.join(" · "))}` : "";
}

/**
 * Whether the call has started in the agent run that is still going on. Calls that never got a result stay partial
 * in the history: after a resume, a compaction or /tree they must not blink.
 */
export function isRunningNow(call: { executionStarted?: boolean; state?: RowState }): boolean {
	const clock = animation();
	return !!clock && call.executionStarted === true && call.state?.[TOOL_RUN] === clock.run;
}

/** What a call is doing at this moment, also one whose row is not drawn. */
export function callStatus(call: Pick<RowContext, "isPartial" | "executionStarted" | "isError"> & { state?: RowState }): ToolStatus {
	if (!call.isPartial) return call.isError || call.state?._failed ? "error" : "success";
	const clock = animation();
	if (!clock) return "success";
	const run = call.state?.[TOOL_RUN];
	if (call.executionStarted) return run === clock.run ? "pending" : "success";
	// Idle: the arguments are streaming in for the current run, not an orphaned call from history.
	return run === clock.run || run === undefined ? "idle" : "success";
}

/** The status of a call that may still run, and whether its dot blinks. */
export function syncToolCallStatus(ctx: Pick<RowContext, "state" | "isPartial" | "executionStarted" | "isError"> & Partial<RowContext>): void {
	// Only once: pi may draw an interrupted or historical call again while a later run goes on.
	if (ctx.isPartial) ctx.state[TOOL_RUN] ??= animation()?.run ?? false;
	ctx.state._toolStatus = callStatus(ctx);
	if (ctx.state._toolStatus === "pending") setupBlinkTimer(ctx);
	else clearBlinkTimer(ctx);
}

export function finishStatus(ctx: Pick<RowContext, "state" | "isError">, failed: boolean | undefined = ctx.isError): void {
	clearBlinkTimer(ctx);
	ctx.state._toolStatus = failed ? "error" : "success";
}

/** For ordinary tools: what a running call has printed, or why it failed. `draw` is for the result of one that worked. */
export function resultRenderer(draw: (result: any, expanded: boolean, theme: Theme, ctx: RowContext) => Component, failure = ""): RowRenderers["renderResult"] {
	return (result, { expanded, isPartial }, theme, ctx) => {
		if (isPartial) return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		finishStatus(ctx);
		if (ctx.isError) return renderFailedOutput(getTextContent(result).trim() || failure, expanded, theme, ctx);
		return draw(result, expanded, theme, ctx);
	};
}

export function shouldRevealCallArgs(ctx: RowContext): boolean {
	if (ctx.argsComplete || ctx.executionStarted) return true;
	const { args } = ctx;
	if (!args || typeof args !== "object") return false;
	return Object.keys(args).some((key) => args[key] !== undefined && args[key] !== null && args[key] !== "");
}

/**
 * The summary of a call's arguments, kept while they do not change. While they stream in, the one it had stays until
 * there is something to show (`reveal`).
 */
export function stableCallSummary(ctx: RowContext, key: "_callSummary" | "_bashHeadline", build: () => string, reveal = shouldRevealCallArgs(ctx)): string {
	const { state } = ctx, { epoch } = palette();
	const cached = state[key], completeKey = `${key}Complete` as const;
	if (!reveal) return cached ?? "";
	if (cached !== undefined && ctx.argsComplete && state[completeKey] === epoch) return cached;
	if (cached && !shouldRevealCallArgs(ctx)) return cached;
	state[completeKey] = ctx.argsComplete ? epoch : undefined;
	return state[key] = build();
}

export function hasOwnArg(args: any, key: string): boolean {
	return !!args && Object.prototype.hasOwnProperty.call(args, key);
}

export function toolStatusDot(ctx: RowContext, theme: Theme): string {
	const status = ctx.state._toolStatus;
	if (status === "success" || status === "error") return `${themeStatusDot(theme, status)} `;
	return `${status === "pending" ? blinkDot(ctx, theme) : themeStatusDot(theme, "dim")} `;
}

// ---------------------------------------------------------------------------
// Branch connector — visual tree from header to output
// ---------------------------------------------------------------------------

// Branches hang under the first letter of the tool's label, two columns in from its ●.
export const BRANCH_INDENT = "  ";

function branchIndent(text: string, continued = false, theme?: Theme): string {
	const prefix = continued ? `${currentToolBranchAnsi(theme)}│${TRANSPARENT_RESET} ` : "  ";
	return `${BRANCH_INDENT}${prefix}${WRAP_MARK}${text}`;
}

function branchLead(text: string, continued = false, theme?: Theme): string {
	return `${BRANCH_INDENT}${currentToolBranchAnsi(theme)}${continued ? "├" : "└"}${TRANSPARENT_RESET} ${WRAP_MARK}${text}`;
}

/**
 * The status line under a tool's label ("Done (3 lines)", "2 matches", "+1 -1 at line 4")
 * in the theme's dim color. Errors keep their colors, and so do the counts of a diff.
 */
function toneStatusLine(text: string, theme?: Theme): string {
	const t = (theme ?? renderTheme()) as any;
	const dim = safeFgAnsi(t, "dim");
	if (!dim || !text.trim()) return text;
	const { TOOL_STATUS_ERROR, FG_ADD, FG_DEL } = palette();
	if ([safeFgAnsi(t, "error"), TOOL_STATUS_ERROR, `${FG_ADD}+`, `${FG_DEL}-`].some((color) => color && text.includes(color))) return text;
	const body = stripForegroundAnsi(text).replace(/\x1b\[0?m/g, (reset) => `${reset}${dim}`);
	return `${dim}${body}\x1b[39m`;
}

/**
 * Hangs the text under the header. The first line is a status line unless `tone` is false: it gets one dim color in place
 * of its own, except where it tells of an error or counts changed lines. Pass false for a command, a path or anything else with colors of its own.
 */
export function withBranch(content: string, theme: Theme, continued = false, tone = true): string {
	if (!content.trim()) return "";
	const [first, ...rest] = content.split("\n");
	return [branchLead(tone ? toneStatusLine(first, theme) : first, continued, theme), ...rest.map((line) => branchIndent(line, continued, theme))].join("\n");
}

/** Cuts the lines that would wrap. */
export const clipped = (text: string): string => text.replaceAll(WRAP_MARK, CLIP_MARK);

export function withClippedBranch(content: string, theme: Theme, continued = false, tone = true): string {
	return clipped(withBranch(content, theme, continued, tone));
}

/** Every block on a branch of its own. */
export const branchTree = (blocks: string[], theme: Theme): string =>
	blocks.map((block, index) => withBranch(block, theme, index < blocks.length - 1, false)).join("\n");

/** `withBranch` with a branch of its own for the last line. */
export function withFinalBranchBlock(content: string, theme: Theme, tone = true): string {
	const last = content.lastIndexOf("\n");
	if (last < 0) return withBranch(content, theme, false, tone);
	return `${withBranch(content.slice(0, last), theme, true, tone)}\n${branchLead(content.slice(last + 1), false, theme)}`;
}

// Only a mounted view may animate, not a headless export or an unrelated event.
export function animation() {
	const scope = configs().scope.getStore();
	return scope?.view ? scope.config.animation?.deref() : undefined;
}

function setupBlinkTimer(ctx: Partial<RowContext>): void {
	if (ctx.state && ctx.invalidate) animation()?.track(ctx.state, redrawFor(ctx as RowContext));
}

function clearBlinkTimer({ state }: Pick<RowContext, "state">): void {
	animation()?.remove(state);
}

function blinkDot({ state }: RowContext, theme: Theme): string {
	if (!state._blinkActive) return themeStatusDot(theme, "dim");
	if (state._agentBreathe) return agentBreatheDot(theme);
	return (animation()?.phase ?? 0) % 2 === 0 ? themeStatusDot(theme, "success") : " ";
}

export function buildPreviewText(
	lines: string[],
	expanded: boolean,
	theme: Theme,
	fallbackCollapsed = 8,
	totalLineCount = lines.length,
	styleLine?: (line: string, index: number) => string,
	moreLine?: (remaining: number, hint: string) => string,
): string {
	if (lines.length === 0 && totalLineCount === 0) return theme.fg("muted", "(no output)");
	const maxLines = collapsedPreviewCount(expanded, fallbackCollapsed);
	// Colors only the lines shown: the output may have many thousands.
	const limit = Math.min(lines.length, maxLines);
	let text = "";
	for (let i = 0; i < limit; i++) {
		const line = styleLine ? styleLine(lines[i], i) : lines[i];
		text += i === 0 ? line : `\n${line}`;
	}
	const remaining = Math.max(0, totalLineCount - limit);
	if (remaining > 0) {
		const hint = inlineDetailHint(expanded, true);
		const footer = moreLine ? moreLine(remaining, hint) : theme.fg("muted", `... (${remaining} more lines${hint})`);
		text += `${text ? "\n" : ""}${footer}`;
	}
	if (expanded && totalLineCount > maxLines) {
		text += `\n${theme.fg("warning", `(display capped at ${maxLines} lines • ${deepExpandKeyHint()})`)}`;
	}
	return text;
}

/** A finished row's result: one line, which opens to the output if the mode allows it. */
export function renderOutput(mode: OutputMode, status: string, lines: string[], notice: string | undefined, expanded: boolean, theme: Theme, ctx: RowContext,
	styleLine: (line: string, index: number) => string, hasMore = lines.length > 0 || !!notice, moreLine?: (remaining: number, hint: string) => string): Text {
	const opened = expanded && mode === "preview";
	let text = status;
	if (mode === "hidden") {
		// Pi puts the whole output into an HTML export where a row draws nothing.
		if (!isExport(ctx)) text = "";
	} else if (opened) {
		if (lines.length > 0) text += `\n${buildPreviewText(lines, true, theme, previewLimit(), lines.length, styleLine, moreLine)}`;
		if (notice) text += `\n${theme.fg("muted", notice)}`;
	} else if (mode === "preview" && hasMore) {
		text += toolOutputDetailHint(false);
	}
	return makeText(ctx.lastComponent, (opened || isExport(ctx) ? withBranch : withClippedBranch)(text, theme));
}

/** The first line, which opens to the rest. */
export function renderFailedOutput(text: string, expanded: boolean, theme: Theme, ctx: RowContext): Text {
	const lines = text.trim().split("\n");
	const red = (line: string) => theme.fg("error", line || " ");
	return makeText(ctx.lastComponent, withBranch(expanded && lines[0]
		? buildPreviewText(lines, true, theme, previewLimit(), lines.length, red)
		: red(lines[0] || "Failed") + (lines.length > 1 ? toolOutputDetailHint(expanded) : ""), theme));
}

/** Colors every line of a block: the terminal starts each one without color. */
export const paintLines = (theme: Theme, color: "error" | "dim", block: string): string =>
	block.split("\n").map((line) => theme.fg(color, line)).join("\n");

const textContent = (result: any, clean: (text: string) => string): string => !Array.isArray(result?.content) ? "" : result.content
	.filter((block: any) => block?.type === "text" && typeof block.text === "string")
	.map((block: any) => clean(block.text))
	.join("\n");
export const getTextContent = (result: any): string => textContent(result, withoutControls);
/** For lines shown as they are. */
export const getColoredContent = (result: any): string => textContent(result, coloredText);
export const getShellOutput = (result: any): string => result.content?.[0]?.type === "text" ? coloredText(result.content[0].text) : "";

export function getFirstImageBlock(result: any): { data: string; mimeType: string } | undefined {
	if (!Array.isArray(result?.content)) return undefined;
	return result.content.find((block: any) => block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string");
}

export function collectNonEmptyLines(text: string, tailLimit?: number): { lines: string[]; total: number } {
	const keepTail = typeof tailLimit === "number" && Number.isFinite(tailLimit);
	const limit = keepTail ? Math.max(0, Math.floor(tailLimit)) : 0;
	const lines: string[] = [];
	let total = 0;
	let start = 0;
	while (start <= text.length) {
		const newline = text.indexOf("\n", start);
		const end = newline === -1 ? text.length : newline;
		const line = text.slice(start, end);
		if (line.trim().length > 0) {
			total++;
			if (!keepTail) {
				lines.push(line);
			} else if (limit > 0) {
				if (lines.length === limit) lines.shift();
				lines.push(line);
			}
		}
		if (newline === -1) break;
		start = newline + 1;
	}
	return { lines, total };
}

export function lineCountLabel(count: number): string {
	return `${count} line${count === 1 ? "" : "s"}`;
}

/**
 * The latest lines of a running call, for `liveToolPreview`. Without it the dot and the number of lines in the header are
 * all that shows.
 */
export function runningPreviewBlock(result: any, expanded: boolean, theme: Theme, ctx: RowContext, read = getTextContent): string {
	syncToolCallStatus(ctx);
	const { state } = ctx, limit = liveToolPreviewLimit(), hasPreview = liveToolPreviewEnabled() && limit > 0;
	// The row is drawn anew for every blink. If it is on the screen, bind.ts has counted its lines already.
	if (!hasPreview && state._liveLineCountSource) return "";
	const { lines, total } = collectNonEmptyLines(read(result).trimEnd(), !hasPreview ? 0 : expanded ? undefined : limit);
	state._liveLineCount = total;
	if (!hasPreview || total === 0) return "";
	const preview = buildPreviewText(lines, expanded, theme, limit, lines.length, (line) => theme.fg("dim", line));
	if (expanded) return withBranch(preview, theme);
	const earlier = total - lines.length;
	const note = earlier > 0 ? `${theme.fg("muted", `... (${earlier} earlier lines${inlineDetailHint(false, true)})`)}\n` : "";
	// Long lines come and go: wrapped, they would change the height of the row.
	return withClippedBranch(note + preview, theme);
}
