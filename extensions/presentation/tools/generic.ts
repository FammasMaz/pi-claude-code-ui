import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Text } from "@earendil-works/pi-tui";

import { agentStatsText, renderAgentToolResult } from "../agents";
import { plainText, shortPath, singleLine } from "../ansi";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	buildPreviewText, clearBlinkTimer, getTextContent, lineCountLabel, liveLineCountTrailing, renderFailedOutput,
	renderOutput, runningPreviewBlock, setToolStatus, setupBlinkTimer, stableCallSummary, syncToolCallStatus,
	toolHeader, toolOutputDetailHint, toolStatusDot, withBranch, withClippedBranch,
} from "../tool-row";
import { renderCodemodeCall, renderCodemodeResult } from "./codemode";
import { packageResult, type PackageRow } from "./packages";
import { summarizeGenericToolCall } from "./summaries";
import { describeSources } from "./tool-output";
import { expandedPreviewLimit, outputMode, previewLimit } from "../../session/scope";
import { genericToolLabel, isAgentFamilyToolName, isMcpToolName } from "../../shared/tool-names";

export function renderGenericToolCall(name: string, args: any, theme: Theme, ctx: RowContext): Text {
	if (name === "codemode") return renderCodemodeCall(args, theme, ctx);
	syncToolCallStatus(ctx);
	// Agent / subagent tools get a size-breathing pending marker, not on/off ●.
	if (isAgentFamilyToolName(name)) ctx.state._agentBreathe = true;
	const sp = (path: string) => shortPath(ctx.cwd ?? process.cwd(), path);
	const summary = stableCallSummary(ctx, "_callSummary", () => summarizeGenericToolCall(name, args, theme, sp));
	// The lines of a running subagent say nothing: its row lists the agents.
	const lines = name === "subagent" ? "" : liveLineCountTrailing(ctx, theme);
	return makeText(ctx.lastComponent, toolHeader(genericToolLabel(name), summary, theme, toolStatusDot(ctx, theme), lines));
}

export function renderGenericToolResult(name: string, result: any, options: any, theme: Theme, ctx: RowContext): Text {
	if (name === "codemode") return renderCodemodeResult(result, !!options?.expanded, !!options?.isPartial, theme, ctx);
	if (isMcpToolName(name)) {
		return renderMcpToolResult(result, !!options?.expanded, !!options?.isPartial, theme, ctx);
	}
	const known = renderPackageResult(name, result, !!options?.expanded, !!options?.isPartial, theme, ctx);
	if (known) return known;
	return renderOpenAiToolResult(
		name,
		{ content: result.content, details: result.details },
		!!options?.expanded,
		!!options?.isPartial,
		theme,
		ctx,
	);
}

const ROW_ICONS = { ok: ["success", "✓"], error: ["error", "✗"], cancelled: ["muted", "⊘"], running: ["warning", "…"] } as const;

function formatPackageRow(row: PackageRow, expanded: boolean, theme: Theme, ctx: RowContext): string {
	const parts: string[] = [];
	if (row.state) parts.push(theme.fg(ROW_ICONS[row.state][0], ROW_ICONS[row.state][1]));
	if (row.label) parts.push(theme.fg("toolTitle", singleLine(row.label)));
	const text = expanded ? plainText(row.text).trim() : truncateToWidth(singleLine(row.text), 100, "…");
	// The terminal starts each line without color.
	const paint = (color: "error" | "dim" | "muted", block: string) => block.split("\n").map((line) => theme.fg(color, line)).join("\n");
	parts.push(paint(row.state === "error" ? "error" : "dim", text));
	const notes = [row.note && singleLine(row.note), row.path && singleLine(shortPath(ctx.cwd ?? process.cwd(), row.path)), row.usage && agentStatsText(row.usage)];
	const note = notes.filter(Boolean).map((part) => theme.fg("muted", ` · ${part}`)).join("");
	const body = expanded && row.body ? `\n${paint("muted", plainText(row.body).trim())}` : "";
	return parts.join(" ") + note + body;
}

function renderPackageResult(name: string, result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text | undefined {
	const known = packageResult(name, ctx.args, result, isPartial, ctx.isError === true);
	if (!known) return undefined;
	if (isPartial) {
		syncToolCallStatus(ctx);
		if (ctx.state?._toolStatus === "pending") setupBlinkTimer(ctx);
	} else {
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError || known.failed ? "error" : "success");
	}
	const raw = isPartial ? "" : getTextContent(result).trim();
	const opened = expanded && known.opens === "text" && raw ? [] : known.rows;
	const shown = opened.slice(0, expanded ? expandedPreviewLimit() : previewLimit());
	const blocks = shown.map((row) => formatPackageRow(row, expanded, theme, ctx));
	const hidden = opened.length - shown.length;
	if (hidden > 0) blocks.push(theme.fg("muted", `... ${hidden} more`));
	if (expanded && raw && known.opens !== "rows") {
		const lines = plainText(raw).split("\n"), tone = known.failed && known.opens === "text" ? "error" : "dim";
		blocks.push(buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg(tone, line || " ")));
	}
	if (!expanded && !isPartial && (hidden > 0 || known.more)) blocks[blocks.length - 1] += toolOutputDetailHint(expanded);
	// What a running agent does changes all the time: wrapped, it would change the height of the row.
	return makeText(ctx.lastComponent, (isPartial && !expanded ? withClippedBranch : withBranch)(blocks.join("\n"), theme, false, false));
}

function renderMcpToolResult(result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text {
	if (isPartial) {
		return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx, {
			styleLine: (line) => theme.fg("dim", line || " "),
		}));
	}
	clearBlinkTimer(ctx);
	setToolStatus(ctx, ctx.isError ? "error" : "success");

	const raw = getTextContent(result).trim();
	if (ctx.isError) return renderFailedOutput(raw, expanded, theme, ctx);
	const lines = raw ? raw.split("\n") : [];
	const mode = outputMode("mcp"), dim = (line: string) => theme.fg("dim", line || " ");
	// One line says more than that there is one.
	if (lines.length === 1 && mode === "preview" && !expanded) return renderOutput(mode, dim(lines[0]), [], undefined, expanded, theme, ctx, dim);
	const status = lines.length ? theme.fg("muted", `${lineCountLabel(lines.length)} returned`) : theme.fg("success", "Done");
	return renderOutput(mode, status, lines, undefined, expanded, theme, ctx, dim);
}

interface ParsedTaskListLine {
	id: string;
	status: string;
	subject: string;
}

function parseTaskListLine(line: string): ParsedTaskListLine | null {
	const match = line.match(/^#(\d+) \[([^\]]+)\] (.+)$/);
	if (!match) return null;
	return {
		id: match[1],
		status: match[2],
		subject: match[3],
	};
}

function formatTaskStatus(status: string, theme: Theme): string {
	if (status === "completed") return theme.fg("success", status);
	if (status === "in_progress") return theme.fg("warning", status);
	return theme.fg("muted", status);
}

function formatOpenAiSuccessLine(name: string, line: string, theme: Theme): string {
	const trimmed = line.trim();
	if (!trimmed) return theme.fg("success", "Done");

	if (name === "TaskCreate") {
		const match = trimmed.match(/^Task #(\d+) created successfully: (.+)$/);
		if (match) {
			return `${theme.fg("success", "Created task")} ${theme.fg("accent", `#${match[1]}`)} ${theme.fg("muted", match[2])}`;
		}
	}

	if (name === "TaskUpdate") {
		const match = trimmed.match(/^Updated task #(\d+) (.+)$/);
		if (match) {
			return `${theme.fg("success", "Updated task")} ${theme.fg("accent", `#${match[1]}`)} ${theme.fg("muted", match[2])}`;
		}
	}

	if (name === "TaskExecute") {
		return `${theme.fg("success", "Started")} ${theme.fg("muted", trimmed)}`;
	}

	if (name === "context_tag") {
		const match = trimmed.match(/^Created tag '([^']+)' at (.+)$/);
		if (match) {
			return `${theme.fg("success", "Created tag")} ${theme.fg("accent", match[1])} ${theme.fg("muted", match[2])}`;
		}
	}

	if (name === "context_checkout") {
		return `${theme.fg("success", "Checked out")} ${theme.fg("muted", trimmed.replace(/^Checked out\s*/i, ""))}`;
	}

	if (name === "TaskStop") {
		return `${theme.fg("success", "Stopped")} ${theme.fg("muted", trimmed)}`;
	}

	return theme.fg("muted", trimmed);
}

function renderTaskListResult(lines: string[], expanded: boolean, theme: Theme, ctx: RowContext): Text {
	const tasks = lines.map(parseTaskListLine).filter((task): task is ParsedTaskListLine => task !== null);
	if (tasks.length === 0) {
		const text = lines.length === 0
			? theme.fg("muted", "no tasks")
			: buildPreviewText(lines, expanded, theme, previewLimit(), lines.length, (line) => theme.fg("dim", line));
		return makeText(ctx.lastComponent, withBranch(text, theme));
	}

	const pending = tasks.filter((task) => task.status === "pending").length;
	const inProgress = tasks.filter((task) => task.status === "in_progress").length;
	const completed = tasks.filter((task) => task.status === "completed").length;
	let summary = theme.fg("muted", `${tasks.length} tasks`);
	const parts: string[] = [];
	if (inProgress > 0) parts.push(`${theme.fg("warning", String(inProgress))} in progress`);
	if (pending > 0) parts.push(`${theme.fg("muted", String(pending))} pending`);
	if (completed > 0) parts.push(`${theme.fg("success", String(completed))} completed`);
	if (parts.length > 0) summary += ` ${theme.fg("muted", "•")} ${parts.join(` ${theme.fg("muted", "•")} `)}`;

	if (!expanded) {
		return makeText(ctx.lastComponent, withBranch(`${summary}${toolOutputDetailHint(expanded)}`, theme));
	}

	const shown = tasks.slice(0, expandedPreviewLimit());
	const preview = shown.map((task) => `${theme.fg("accent", `#${task.id}`)} ${formatTaskStatus(task.status, theme)} ${theme.fg("dim", task.subject)}`);
	const remaining = tasks.length - shown.length;
	if (remaining > 0) preview.push(theme.fg("muted", `… ${remaining} more tasks`));
	return makeText(ctx.lastComponent, withBranch(`${summary}\n${preview.join("\n")}`, theme));
}

function renderOpenAiToolResult(name: string, result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text {
	if (name === "Agent") {
		const agentRow = renderAgentToolResult(result, expanded, isPartial, theme, ctx);
		if (agentRow) return agentRow;
	}
	if (isPartial) {
		return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
	}
	clearBlinkTimer(ctx);
	setToolStatus(ctx, ctx.isError ? "error" : "success");

	const raw = getTextContent(result).trim();
	const lines = raw ? raw.split("\n") : [];
	if (ctx.isError) return renderFailedOutput(raw, expanded, theme, ctx);
	if (lines.length === 0) return makeText(ctx.lastComponent, withBranch(theme.fg("success", "Done"), theme));
	if (name === "TaskList") {
		return renderTaskListResult(lines, expanded, theme, ctx);
	}

	const sources = name === "web_search" ? describeSources(result.details) : undefined;
	if (lines.length === 1) {
		const line = singleLine(lines[0]);
		// As much as a closed row needs to say it all.
		if (expanded || (!sources && visibleWidth(line) <= 100)) {
			return makeText(ctx.lastComponent, withBranch(formatOpenAiSuccessLine(name, line, theme), theme));
		}
	}

	const statusText = theme.fg("muted", sources || `${lineCountLabel(lines.length)} returned`);
	if (!expanded) {
		return makeText(ctx.lastComponent, withBranch(`${statusText}${toolOutputDetailHint(expanded)}`, theme));
	}

	const preview = buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg("dim", line || " "));
	return makeText(ctx.lastComponent, withBranch(`${statusText}\n${preview}`, theme));
}
