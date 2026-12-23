import { keyHint, keyText, rawKeyHint, type Theme, type ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component, Text } from "@earendil-works/pi-tui";

import { CLIP_MARK, stripForegroundAnsi, TRANSPARENT_RESET, withoutControls, WRAP_MARK } from "./ansi";
import { isExport, redrawFor } from "./components";
import { applyThemePaletteIfNeeded, currentToolBranchAnsi, palette, renderTheme, safeFgAnsi } from "./palette";
import type { RowContext, RowState } from "./row-state";
import { makeText } from "./text";
import { configs } from "../session/config";
import { collapsedPreviewCount, extraDetail, liveToolPreviewEnabled, liveToolPreviewLimit, previewLimit, type OutputMode } from "../session/scope";

export type ToolStatus = "pending" | "success" | "error";

/** How one kind of tool draws its call and its result. */
export interface RowRenderers {
	renderCall(args: any, theme: Theme, ctx: RowContext): Component;
	renderResult(result: any, options: ToolRenderResultOptions, theme: Theme, ctx: RowContext): Component;
}

export const TOOL_RUN = Symbol.for("pi-claude-code-ui:tool-run");

// Claude Code: solid filled circle that is either fully present or fully gone
// while pending — never a hollow outlined ○. Classic ● + bold is the sweet
// spot for ordinary tools. Agent-family tools use a breathing size cycle.
const STATUS_DOT_FILLED = "●";
export const STATUS_DOT_BOLD = "\x1b[1m";
// Single-cell glyphs only (⬤ is often double-width and walks the baseline).
// Optical sizes share the same cell so the center stays put while breathing:
// big ● → medium • → small · → invisible → small · → medium •
const AGENT_BREATHE_GLYPHS = ["●", "•", "·", " ", "·", "•"] as const;
const AGENT_BREATHE_LEN = AGENT_BREATHE_GLYPHS.length;

export function paintStatusDot(colorAnsi: string): string {
	return `${colorAnsi}${STATUS_DOT_BOLD}${STATUS_DOT_FILLED}${TRANSPARENT_RESET}`;
}

function themeStatusDot(theme: Theme, colorKey: "success" | "error" | "dim" | "muted"): string {
	// theme.fg may not preserve nested SGR cleanly — color the glyph string itself.
	return theme.fg(colorKey, `${STATUS_DOT_BOLD}${STATUS_DOT_FILLED}`);
}

function agentBreatheGlyphRaw(): string {
	// Always exactly one display cell — matches ordinary tool dots, keeps titles aligned.
	return AGENT_BREATHE_GLYPHS[(animation()?.phase ?? 0) % AGENT_BREATHE_LEN];
}

export function paintAgentBreatheDot(colorAnsi: string = palette().TOOL_STATUS_SUCCESS): string {
	const glyph = agentBreatheGlyphRaw();
	if (glyph === " ") return " ";
	// Bold only on the largest frame so weight changes without shifting the cell.
	const bold = glyph === "●" ? STATUS_DOT_BOLD : "";
	return `${colorAnsi}${bold}${glyph}${TRANSPARENT_RESET}`;
}

function agentBreatheDot(theme: Theme): string {
	const glyph = agentBreatheGlyphRaw();
	if (glyph === " ") return " ";
	const bold = glyph === "●" ? STATUS_DOT_BOLD : "";
	return theme.fg("success", `${bold}${glyph}`);
}

function configuredKeyHint(binding: Parameters<typeof keyText>[0], fallbackKey: string, description: string): string {
	try {
		if (keyText(binding).trim()) return keyHint(binding, description);
	} catch { /* fall back below */ }
	return rawKeyHint(fallbackKey, description);
}

function deepExpandKeyHint(): string {
	return rawKeyHint("ctrl+shift+o", extraDetail() ? "less detail" : "more detail");
}

/** " • ctrl+shift+o more detail", for text that is already in parentheses. */
function deepExpandHint(): string {
	return ` • ${deepExpandKeyHint()}`;
}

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
	applyThemePaletteIfNeeded(theme);
	const label = theme.fg("toolTitle", theme.bold(tool));
	const body = summary
		? `${label} ${WRAP_MARK}${theme.fg(summaryColor, summary)}`
		: label;
	return trailing ? `${prefix}${body}${trailing}` : `${prefix}${body}`;
}

export function liveLineCountTrailing(ctx: RowContext, theme: Theme): string {
	if (ctx?.isPartial !== true) return "";
	const count = ctx?.state?._liveLineCount;
	if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return "";
	return ` ${theme.fg("muted", `(${lineCountLabel(count)})`)}`;
}

export function setToolStatus(ctx: Pick<RowContext, "state">, status: RowState["_toolStatus"]): void {
	if (ctx?.state) ctx.state._toolStatus = status;
}

export function syncToolCallStatus(ctx: Pick<RowContext, "state" | "isPartial" | "executionStarted" | "isError">): void {
	if (ctx?.isPartial) {
		// Blink only for tools that actually started in the current agent run.
		// History rebuilds (resume, compaction, /tree) leave unmatched tool calls
		// with isPartial=true forever and never set executionStarted — those must
		// render settled, not keep a pending blink alive across sessions.
		const clock = animation();
		const started = ctx.executionStarted === true;
		// Pi can invalidate an interrupted partial while a later run is active.
		if (started && ctx.state) ctx.state[TOOL_RUN] ??= clock?.run ?? false;
		if (clock && started && ctx.state?.[TOOL_RUN] === clock.run) {
			setToolStatus(ctx, "pending");
			return;
		}
		if (clock && !started) {
			// Args still streaming before tool_execution_start — static, no blink.
			setToolStatus(ctx, "idle");
			clearBlinkTimer(ctx);
			return;
		}
		setToolStatus(ctx, "success");
		clearBlinkTimer(ctx);
		return;
	}
	setToolStatus(ctx, ctx.isError || ctx.state?._failed ? "error" : "success");
	clearBlinkTimer(ctx);
}

export function shouldRevealCallArgs(ctx: RowContext): boolean {
	if (ctx?.argsComplete === true || ctx?.executionStarted === true) return true;
	const args = ctx?.args;
	if (!args || typeof args !== "object") return false;
	return Object.keys(args).some((key) => args[key] !== undefined && args[key] !== null && args[key] !== "");
}

export function stableCallSummary(ctx: RowContext, key: "_callSummary" | "_bashHeadline", build: () => string, reveal = shouldRevealCallArgs(ctx)): string {
	const state = ctx?.state;
	const cached = state?.[key];
	const completeKey = `${key}Complete` as const;
	if (!reveal) return typeof cached === "string" ? cached : "";
	if (ctx?.argsComplete === true && state?.[completeKey] === true && typeof cached === "string") return cached;
	if (!shouldRevealCallArgs(ctx) && typeof cached === "string" && cached) return cached;
	const summary = build();
	if (state) {
		state[key] = summary;
		if (ctx?.argsComplete === true) state[completeKey] = true;
		else delete state[completeKey];
	}
	return summary;
}

export function hasOwnArg(args: any, key: string): boolean {
	return !!args && Object.prototype.hasOwnProperty.call(args, key);
}

export function toolStatusDot(ctx: RowContext, theme: Theme): string {
	const status = ctx.state?._toolStatus;
	if (status === "success") return `${themeStatusDot(theme, "success")} `;
	if (status === "error") return `${themeStatusDot(theme, "error")} `;
	if (status === "idle") return `${themeStatusDot(theme, "dim")} `;
	return `${blinkDot(ctx, theme)} `;
}

// ---------------------------------------------------------------------------
// Branch connector — visual tree from header to output
// ---------------------------------------------------------------------------

// Connectors hang under the first letter of the tool's label, two columns in from its ●
// (`● Edit stats.py` / `  └ +1 -1 at line 4`), like Claude Code and pi-polish.
export const BRANCH_INDENT = "  ";

function branchIndent(text: string, continued = false, theme?: Theme): string {
	const rule = currentToolBranchAnsi(theme);
	// Align under bare `├ `/`└ ` (│ + one space, or two spaces when closed).
	const prefix = continued ? `${rule}│${TRANSPARENT_RESET} ` : "  ";
	return `${BRANCH_INDENT}${prefix}${WRAP_MARK}${text}`;
}

function branchLead(text: string, continued = false, theme?: Theme): string {
	const rule = currentToolBranchAnsi(theme);
	// Bare tee/corner only — no horizontal ─ arm.
	return `${BRANCH_INDENT}${rule}${continued ? "├" : "└"}${TRANSPARENT_RESET} ${WRAP_MARK}${text}`;
}

/**
 * The status line under a tool's label ("Done (3 lines)", "2 matches", "+1 -1 at line 4")
 * in the theme's dim color, as pi-polish draws it. Errors keep their red.
 */
function toneStatusLine(text: string, theme?: Theme): string {
	const t = (theme ?? renderTheme()) as any;
	const dim = safeFgAnsi(t, "dim");
	if (!dim || !text.trim()) return text;
	const error = safeFgAnsi(t, "error");
	if ((error && text.includes(error)) || text.includes(palette().TOOL_STATUS_ERROR)) return text;
	const body = stripForegroundAnsi(text).replace(/\x1b\[0?m/g, (reset) => `${reset}${dim}`);
	return `${dim}${body}\x1b[39m`;
}

/** `tone`: the first line is a status line (dim); pass false when it is content (a command, a path). */
export function withBranch(content: string, theme: Theme, continued = false, tone = true): string {
	if (!content || !content.trim()) return "";
	const lines = content.split("\n");
	const first = tone ? toneStatusLine(lines[0] ?? "", theme) : lines[0] ?? "";
	if (lines.length === 1) return branchLead(first, continued, theme);
	const rest = lines.slice(1).map((line) => branchIndent(line, continued, theme));
	return `${branchLead(first, continued, theme)}\n${rest.join("\n")}`;
}

export function withClippedBranch(content: string, theme: Theme, continued = false, tone = true): string {
	return withBranch(content, theme, continued, tone).replaceAll(WRAP_MARK, CLIP_MARK);
}

export function withFinalBranchBlock(content: string, theme: Theme, tone = true): string {
	if (!content || !content.trim()) return "";
	const lines = content.split("\n");
	const first = tone ? toneStatusLine(lines[0] ?? "", theme) : lines[0] ?? "";
	if (lines.length === 1) return branchLead(first, false, theme);
	const middle = lines.slice(1, -1).map((line) => branchIndent(line, true, theme));
	const last = lines[lines.length - 1] ?? "";
	return [branchLead(first, true, theme), ...middle, branchLead(last, false, theme)].join("\n");
}

// Only a mounted view may animate, not a headless export or an unrelated event.
export function animation() {
	const scope = configs().scope.getStore();
	return scope?.view ? scope.config.animation?.deref() : undefined;
}

export function setupBlinkTimer(ctx: RowContext): void {
	if (ctx?.state && typeof ctx.invalidate === "function") {
		animation()?.track(ctx.state, redrawFor(ctx));
	}
}

export function clearBlinkTimer(ctx: Pick<RowContext, "state">): void {
	if (ctx?.state) animation()?.remove(ctx.state);
}

function blinkDot(ctx: RowContext, theme: Theme): string {
	// Only true in-flight tools arm the blink timer. Idle partials (args still
	// streaming, or history rows left isPartial without a result) stay static.
	if (ctx?.state?._toolStatus !== "pending") {
		return themeStatusDot(theme, "dim");
	}
	setupBlinkTimer(ctx);
	if (ctx.state._blinkActive !== true) return " ";
	// Agent-family tools breathe through sizes; ordinary tools still on/off ●.
	if (ctx?.state?._agentBreathe === true) {
		return agentBreatheDot(theme);
	}
	// Claude Code: solid filled circle that either shows or fully disappears —
	// never a hollow outlined ○ in the off phase.
	return (animation()?.phase ?? 0) % 2 === 0 ? themeStatusDot(theme, "success") : " ";
}

export function buildPreviewText(
	lines: string[],
	expanded: boolean,
	theme: Theme,
	fallbackCollapsed = 8,
	totalLineCount = lines.length,
	styleLine?: (line: string, index: number) => string,
): string {
	if (lines.length === 0 && totalLineCount === 0) return theme.fg("muted", "(no output)");
	const maxLines = collapsedPreviewCount(expanded, fallbackCollapsed);
	// Only style/join the lines we will actually display. Callers used to map
	// theme.fg over the entire output array first, which scaled with full tool
	// output even when only 8–10 lines were shown.
	const limit = Math.min(lines.length, maxLines);
	let text = "";
	for (let i = 0; i < limit; i++) {
		const line = styleLine ? styleLine(lines[i], i) : lines[i];
		text += i === 0 ? line : `\n${line}`;
	}
	const remaining = Math.max(0, totalLineCount - limit);
	if (remaining > 0) {
		text += `${text ? "\n" : ""}${theme.fg("muted", `... (${remaining} more lines${inlineDetailHint(expanded, true)})`)}`;
	}
	if (expanded && totalLineCount > maxLines) {
		text += `\n${theme.fg("warning", `(display capped at ${maxLines} lines${deepExpandHint()})`)}`;
	}
	return text;
}

/** A finished row's result. The mode decides only the closed row: an open one always shows the output. */
export function renderOutput(mode: OutputMode, status: string, lines: string[], notice: string | undefined, expanded: boolean, theme: Theme, ctx: RowContext,
	styleLine: (line: string, index: number) => string): Text {
	let text = status;
	if (expanded || mode === "preview") {
		if (lines.length > 0) text += `\n${buildPreviewText(lines, expanded, theme, previewLimit(), lines.length, styleLine)}`;
		if (expanded && notice) text += `\n${theme.fg("muted", notice)}`;
	} else if (mode === "hidden" && !isExport(ctx)) {
		text = "";
	} else if (lines.length > 0) {
		// An HTML export lands here for hidden rows too: Pi offers no way to open an empty one.
		text += toolOutputDetailHint(expanded);
	}
	// A closed row takes no more rows than its preview has lines, however long they are: JSON is often one line.
	return makeText(ctx.lastComponent, expanded || isExport(ctx) ? withBranch(text, theme) : withClippedBranch(text, theme));
}

/** Shown in every mode. */
export function renderFailedOutput(text: string, expanded: boolean, theme: Theme, ctx: RowContext): Text {
	const lines = text.trim().split("\n");
	const red = (line: string) => theme.fg("error", line || " ");
	return makeText(ctx.lastComponent, withBranch(expanded && lines[0]
		? buildPreviewText(lines, true, theme, previewLimit(), lines.length, red)
		: red(lines[0] || "Failed") + (lines.length > 1 ? toolOutputDetailHint(expanded) : ""), theme));
}

export function getTextContent(result: any): string {
	if (!Array.isArray(result?.content)) return "";
	return result.content
		.filter((block: any) => block?.type === "text" && typeof block.text === "string")
		.map((block: any) => withoutControls(block.text))
		.join("\n");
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

export function runningPreviewBlock(
	result: any,
	expanded: boolean,
	theme: Theme,
	ctx: RowContext,
	options: { lines?: string[]; totalLineCount?: number; styleLine?: (line: string) => string; tail?: boolean } = {},
): string {
	// Keep the header status dot blinking while partial output streams. Call/result
	// renderers share rendererState, so setupBlinkTimer here re-arms the same key
	// the call header uses — but only when this tool actually started executing.
	syncToolCallStatus(ctx);
	if (ctx?.state?._toolStatus === "pending") setupBlinkTimer(ctx);
	else clearBlinkTimer(ctx);

	const limit = liveToolPreviewLimit();
	let lines: string[];
	let totalLineCount: number;
	if (options.lines) {
		lines = options.lines;
		totalLineCount = options.totalLineCount ?? lines.length;
	} else {
		// Single-pass collect; when collapsed only keep the preview window.
		const raw = getTextContent(result).replace(/\r\n/g, "\n").trimEnd();
		const collected = collectNonEmptyLines(raw, expanded ? undefined : limit);
		lines = collected.lines;
		totalLineCount = collected.total;
	}
	// Line count lives on the tool heading (via liveLineCountTrailing); keep it in
	// renderer state so the next renderCall pass can pick it up.
	if (ctx?.state) ctx.state._liveLineCount = totalLineCount;

	if (!liveToolPreviewEnabled() || limit <= 0 || totalLineCount === 0) {
		// No status row — the blinking ● on the header is the only running indicator.
		return "";
	}

	const styleLine = options.styleLine ?? ((line: string) => theme.fg("dim", line || " "));
	// Prefer pre-collected tail lines; otherwise only take what the preview needs.
	const previewSource = options.tail && !expanded
		? (lines.length > limit ? lines.slice(-limit) : lines)
		: lines;
	// For tail previews the "earlier lines" prefix owns the remaining count — pass
	// previewSource.length so buildPreviewText doesn't also append "more lines".
	const previewTotal = options.tail && !expanded ? previewSource.length : totalLineCount;
	let preview = buildPreviewText(previewSource, expanded, theme, limit, previewTotal, styleLine);
	if (options.tail && !expanded && totalLineCount > previewSource.length) {
		preview = `${theme.fg("muted", `... (${totalLineCount - previewSource.length} earlier lines${inlineDetailHint(expanded, true)})`)}\n${preview}`;
	}
	// Long lines come and go: wrapped, they would change the height of the row.
	return (expanded ? withBranch : withClippedBranch)(preview, theme);
}
