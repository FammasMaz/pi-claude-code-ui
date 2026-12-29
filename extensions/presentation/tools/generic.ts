import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Text } from "@earendil-works/pi-tui";

import { agentStatsText, renderAgentToolResult } from "../agents";
import { KEEP_TAIL_MARK, plainText, shortPath, singleLine } from "../ansi";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	branchTree, buildPreviewText, callHeader, clipped, finishStatus, getColoredContent, getFirstImageBlock, getTextContent, paintLines, lineCountLabel, renderFailedOutput,
	renderOutput, resultRenderer, runningPreviewBlock, stableCallSummary, stepIcon, syncToolCallStatus, toolOutputDetailHint, withBranch,
	type RowRenderers,
} from "../tool-row";
import { packageResult, type PackageRow } from "./packages";
import { summarizeToolCall } from "./summaries";
import { describeSources } from "./tool-output";
import { expandedPreviewLimit, outputMode, previewLimit } from "../../session/scope";
import { genericToolLabel, isAgentFamilyToolName, isMcpToolName } from "../../shared/tool-names";

/** A tool without a row of its own: MCP, the packages we know, and any other. */
export function genericRow(name: string): RowRenderers {
	const renderOther = resultRenderer((result, expanded, theme, ctx) => renderOtherResult(name, result, expanded, theme, ctx));
	return {
		renderCall(args, theme, ctx) {
			if (isAgentFamilyToolName(name)) ctx.state._agentBreathe = true;
			const summary = stableCallSummary(ctx, "_callSummary", () => summarizeToolCall(name, args, theme, (path) => shortPath(ctx.cwd ?? process.cwd(), path)));
			// The number of lines of a running subagent says nothing: its row lists the agents.
			return makeText(ctx.lastComponent, callHeader(genericToolLabel(name), summary, theme, ctx, name === "subagent" ? "" : undefined));
		},
		renderResult(result, options, theme, ctx) {
			const { expanded, isPartial } = options;
			if (isMcpToolName(name)) return renderMcpToolResult(result, expanded, isPartial, theme, ctx);
			return renderPackageResult(name, result, expanded, isPartial, theme, ctx)
				?? (name === "Agent" ? renderAgentToolResult(result, expanded, isPartial, theme, ctx) : undefined)
				?? renderOther(result, options, theme, ctx);
		},
	};
}

/** What a closed row shows of an answer, a task or an error. */
const ROW_TEXT_WIDTH = 100;

function formatPackageRow(row: PackageRow, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): string {
	const parts: string[] = [];
	if (row.state) parts.push(stepIcon(row.state, theme));
	if (row.label) parts.push(theme.fg("toolTitle", singleLine(row.label)));
	const lines = expanded ? plainText(row.text).trim().split("\n") : [truncateToWidth(singleLine(row.text), ROW_TEXT_WIDTH, "…")];
	const tone = row.state === "error" ? "error" : "toolOutput";
	const notes = [row.note && singleLine(row.note), row.path && singleLine(shortPath(ctx.cwd ?? process.cwd(), row.path)), row.usage && agentStatsText(row.usage)];
	const note = notes.filter(Boolean).map((part) => theme.fg("muted", ` · ${part}`)).join("");
	const tail = isPartial && !expanded && note ? `${KEEP_TAIL_MARK}${note}` : note;
	// They are about the whole entry, not about the last line of a long error.
	parts.push(buildPreviewText(lines, expanded, theme, 1, lines.length, (line, index) => theme.fg(tone, line || " ") + (index === 0 ? tail : "")));
	const body = expanded && row.body ? `\n${paintLines(theme, "dim", plainText(row.body).trim())}` : "";
	return parts.join(" ") + body;
}

function renderPackageResult(name: string, result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text | undefined {
	const known = packageResult(name, ctx.args, result, isPartial, ctx.isError === true);
	if (!known) return undefined;
	if (isPartial) syncToolCallStatus(ctx);
	else finishStatus(ctx, ctx.isError || known.failed);
	const raw = isPartial ? "" : getTextContent(result).trim();
	const opened = !expanded ? known.rows : known.opens === "text" && raw ? [] : known.openRows ?? known.rows;
	const shown = opened.slice(0, expanded ? expandedPreviewLimit() : previewLimit());
	const blocks = shown.map((row) => formatPackageRow(row, expanded, isPartial, theme, ctx));
	const hidden = opened.length - shown.length;
	if (hidden > 0) blocks.push(theme.fg("muted", `... ${hidden} more`));
	if (expanded && raw && known.opens !== "rows") {
		const lines = plainText(raw).split("\n"), tone = known.failed && known.opens === "text" ? "error" : "dim";
		blocks.push(buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg(tone, line || " ")));
	}
	const hasExtra = hidden > 0
		|| !!known.openRows
		|| shown.some((row) => visibleWidth(singleLine(row.text)) > ROW_TEXT_WIDTH || plainText(row.text).trim().includes("\n") || !!row.body)
		|| (known.opens === "both" && raw.length > 0)
		|| (known.opens === "text" && raw.length > 0 && (raw.includes("\n") || raw !== singleLine(shown[0]?.text ?? "")));
	if (!expanded && !isPartial && (hasExtra || known.more)) blocks[blocks.length - 1] += toolOutputDetailHint(expanded);
	// What a running agent does changes all the time: wrapped, it would change the height of the row.
	const tree = branchTree(blocks, theme);
	return makeText(ctx.lastComponent, isPartial && !expanded ? clipped(tree) : tree);
}

function renderMcpToolResult(result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text {
	if (isPartial) return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
	finishStatus(ctx);

	const mode = outputMode("mcp"), dim = (line: string) => theme.fg("dim", line || " ");
	if (ctx.isError) {
		const text = getTextContent(result).trim();
		if (mode === "preview") return renderFailedOutput(text, expanded, theme, ctx);
		// All of the line: the row does not open.
		if (mode === "summary") return makeText(ctx.lastComponent, withBranch(theme.fg("error", text.split("\n")[0] || "Failed"), theme));
		return renderOutput(mode, theme.fg("error", "Failed"), [], undefined, expanded, theme, ctx, dim);
	}
	const text = getColoredContent(result).trim(), lines = text ? text.split("\n") : [], image = !!getFirstImageBlock(result);
	const status = lines.length ? theme.fg("muted", `${lineCountLabel(lines.length)} returned`) : theme.fg("success", image ? "Image returned" : "Done");
	return renderOutput(mode, status, lines, undefined, expanded, theme, ctx, dim, lines.length > 0 || image);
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

function formatSuccessLine(name: string, line: string, theme: Theme): string {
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

function renderOtherResult(name: string, result: any, expanded: boolean, theme: Theme, ctx: RowContext): Text {
	const raw = getTextContent(result).trim();
	const lines = raw ? raw.split("\n") : [];
	if (lines.length === 0) return makeText(ctx.lastComponent, withBranch(theme.fg("success", "Done"), theme));
	if (name === "TaskList") {
		return renderTaskListResult(lines, expanded, theme, ctx);
	}

	const sources = name === "web_search" ? describeSources(result.details) : undefined;
	if (lines.length === 1) {
		const line = singleLine(lines[0]);
		// As much as a closed row needs to say it all.
		if (expanded || (!sources && visibleWidth(line) <= 100)) {
			return makeText(ctx.lastComponent, withBranch(formatSuccessLine(name, line, theme), theme));
		}
	}

	const statusText = theme.fg("muted", sources || `${lineCountLabel(lines.length)} returned`);
	if (!expanded) {
		return makeText(ctx.lastComponent, withBranch(`${statusText}${toolOutputDetailHint(expanded)}`, theme));
	}

	const preview = buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg("dim", line || " "));
	return makeText(ctx.lastComponent, withBranch(`${statusText}\n${preview}`, theme));
}
