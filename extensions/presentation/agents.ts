import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";

import { ANSI_RE, clampLineWidth, normalizeLeadingCheckGlyph, singleLine, stripAnsi, TRANSPARENT_RESET, trimRenderedBlankLines } from "./ansi";
import { currentToolBranchAnsi, palette, renderTheme, safeFgAnsi } from "./palette";
import type { RowContext } from "./row-state";
import { borderLine, makeText } from "./text";
import { formatWorkedDuration } from "./thinking";
import {
	BRANCH_INDENT, buildPreviewText, clearBlinkTimer, getTextContent, paintStatusDot, setToolStatus, STATUS_DOT_BOLD,
	toolOutputDetailHint, withBranch, withClippedBranch, withFinalBranchBlock,
} from "./tool-row";
import { backgroundMode, previewLimit } from "../session/scope";

export function formatTodoOverlayLines(lines: string[], width: number): string[] {
	// Hot path: nearly every Container.render hits this. Bail after the first
	// non-empty line unless it's actually the Magic Context todo overlay.
	let firstContent: string | undefined;
	for (let i = 0; i < lines.length; i++) {
		const plain = stripAnsi(lines[i]).trim();
		if (!plain) continue;
		firstContent = plain;
		break;
	}
	if (!firstContent || !/^[●○]\s+Todos\s+—/.test(firstContent)) return lines;
	return lines.map((line) => {
		const plain = stripAnsi(line);
		if (/^[●○]\s+Todos\s+—/.test(plain)) return clampLineWidth(` ${line}`, width);
		// Magic Context emits `├─` / `└─` or bare `├` / `└`; strip any arm to bare tee/corner.
		if (!/^[├└]─?\s+[✓○◐✗●⬤•]\s/.test(plain) && !/^[├└]─?\s+/.test(plain)) return line;
		const withoutTodoHash = line.replace(/#(?=[A-Za-z0-9_-]+)/, "");
		const bare = withoutTodoHash.replace(/([├└])─/, "$1");
		const colored = bare.replace(/[├└]/, (branch) => `${currentToolBranchAnsi()}${branch}${TRANSPARENT_RESET}`);
		return clampLineWidth(` ${BRANCH_INDENT}${colored}`, width);
	});
}

// ---------------------------------------------------------------------------
// pi-subagents (@tintinweb/pi-subagents): Agent rows, completion notices and the live
// "Agents" widget, drawn with the same dots, connectors and indentation as tool rows.
// ---------------------------------------------------------------------------

function branchGlyph(glyph: "├" | "└" | "│"): string {
	return `${currentToolBranchAnsi()}${glyph}${TRANSPARENT_RESET}`;
}

function formatAgentTokens(tokens: unknown): string {
	if (typeof tokens === "string") return tokens.trim();
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "";
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k tokens` : `${tokens} tokens`;
}

/** "3 turns · 4 tool uses · 28.5k tokens · 5s" from pi-subagents' details. */
export function agentStatsText(details: any, durationMs?: number): string {
	const parts: string[] = [];
	if (typeof details?.modelName === "string" && details.modelName) parts.push(details.modelName);
	const turns = Number(details?.turnCount);
	if (Number.isFinite(turns) && turns > 1) parts.push(`${turns} turns`);
	const toolUses = Number(details?.toolUses);
	if (Number.isFinite(toolUses) && toolUses > 0) parts.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);
	const tokens = formatAgentTokens(details?.tokens ?? details?.totalTokens);
	if (tokens) parts.push(tokens);
	const ms = Number(durationMs ?? details?.durationMs);
	if (Number.isFinite(ms) && ms > 0) parts.push(formatWorkedDuration(ms));
	return parts.join(" · ");
}

/** Result rows for pi-subagents' Agent tool, or undefined to use the generic rendering. */
export function renderAgentToolResult(result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text | undefined {
	const details = result?.details;
	const status = typeof details?.status === "string" ? details.status : undefined;
	if (!status || ctx.isError) return undefined;
	const stats = agentStatsText(details);
	const statsSuffix = stats ? theme.fg("muted", ` · ${stats}`) : "";
	if (isPartial || status === "running" || status === "queued") {
		const activity = typeof details.activity === "string" && singleLine(details.activity) || "thinking…";
		// It changes all the time: wrapped, it would change the height of the row.
		return makeText(ctx.lastComponent, withClippedBranch(`${theme.fg("dim", activity)}${statsSuffix}`, theme));
	}
	clearBlinkTimer(ctx);
	if (status === "background") {
		setToolStatus(ctx, "success");
		const id = typeof details.agentId === "string" ? theme.fg("muted", ` (${details.agentId})`) : "";
		return makeText(ctx.lastComponent, withBranch(`${theme.fg("dim", "Running in background")}${id}`, theme));
	}
	if (status === "completed" || status === "steered") {
		setToolStatus(ctx, "success");
		const label = status === "steered" ? theme.fg("warning", "Wrapped up (turn limit)") : theme.fg("success", "Done");
		const text = getTextContent(result).trim();
		if (!expanded || !text) {
			return makeText(ctx.lastComponent, withBranch(`${label}${statsSuffix}${text ? toolOutputDetailHint(expanded) : ""}`, theme));
		}
		const lines = text.split("\n");
		const preview = buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg("dim", line || " "));
		return makeText(ctx.lastComponent, withBranch(`${label}${statsSuffix}\n${preview}`, theme));
	}
	if (status === "stopped") {
		setToolStatus(ctx, "success");
		return makeText(ctx.lastComponent, withBranch(`${theme.fg("muted", "Stopped")}${statsSuffix}`, theme));
	}
	setToolStatus(ctx, "error");
	const reason = status === "aborted" ? "Aborted (max turns exceeded)" : `Error: ${details.error ?? "unknown"}`;
	return makeText(ctx.lastComponent, withBranch(`${theme.fg("error", reason)}${statsSuffix}`, theme));
}

/** A finished background agent's notice, drawn like a finished tool row. */
export function renderSubagentNotificationLines(details: any, expanded: boolean, width: number, theme: Theme): string[] {
	const agents = [details, ...(Array.isArray(details?.others) ? details.others : [])].filter((agent) => agent && typeof agent === "object");
	const blocks: string[][] = [];
	for (const agent of agents) {
		const status = String(agent.status ?? "completed");
		const failed = status === "error" || status === "stopped" || status === "aborted";
		const dot = paintStatusDot(failed ? palette().TOOL_STATUS_ERROR : palette().TOOL_STATUS_SUCCESS);
		const statusLabel = status === "steered" ? "completed (turn limit)" : status;
		const header = ` ${dot} ${theme.fg("toolTitle", theme.bold("Agent"))} ${theme.fg("accent", String(agent.description ?? "agent"))} ${theme.fg(failed ? "error" : "muted", statusLabel)}`;
		const body: string[] = [];
		const stats = agentStatsText(agent);
		if (stats) body.push(theme.fg("dim", stats));
		const preview = String(agent.resultPreview ?? "").trim();
		if (preview) {
			const previewLines = preview.split("\n");
			const shown = expanded ? previewLines.slice(0, 30) : [previewLines[0] ?? ""];
			for (const line of shown) body.push(theme.fg("dim", line || " "));
		}
		if (expanded && typeof agent.outputFile === "string" && agent.outputFile) {
			body.push(theme.fg("muted", `transcript: ${agent.outputFile}`));
		}
		const lines = [header];
		body.forEach((line, index) => lines.push(` ${BRANCH_INDENT}${branchGlyph(index === body.length - 1 ? "└" : "├")} ${line}`));
		blocks.push(lines.map((line) => clampLineWidth(line, width)));
	}
	return blocks.flatMap((block, index) => (index === 0 ? block : ["", ...block]));
}

const ANSI_PREFIX = "((?:\\x1b\\[[0-9;]*m)*)";
const AGENT_WIDGET_HEADING_RE = new RegExp(`^${ANSI_PREFIX}([●○])${ANSI_PREFIX}\\s+${ANSI_PREFIX}Agents`);
const AGENT_WIDGET_ITEM_RE = new RegExp(`^${ANSI_PREFIX}([├└])─${ANSI_PREFIX} (.*)$`);
const AGENT_WIDGET_ACTIVITY_RE = new RegExp(`^${ANSI_PREFIX}(│| )  ${ANSI_PREFIX}(?:${ANSI_PREFIX})?\\s*⎿\\s+(.*)$`);

/**
 * pi-subagents' "Agents" widget lines, re-indented to match tool rows. Running agents keep
 * pi-subagents' own spinner: it advances on pi-subagents' timer, which keeps running after the
 * turn ends, while our tool-row animation only advances while a tool row is busy.
 */
// A finished agent's status glyph (✓ done, ✗ error or aborted, ■ stopped) becomes the ● that
// tool rows use, keeping pi-subagents' color for it (green, red, dim).
const AGENT_WIDGET_STATUS_GLYPH_RE = /^((?:\x1b\[[0-9;]*m)*)[✓✔✗■]((?:\x1b\[[0-9;]*m)*)(?=\s)/;

export function restyleAgentWidgetLines(lines: string[], width: number): string[] {
	if (!Array.isArray(lines)) return lines;
	return lines.map((raw) => {
		if (typeof raw !== "string") return raw;
		// A widget line is one terminal row. pi-subagents puts the start of an agent's error
		// in its row, and errors can span lines ("…exhausted for codex\n\nCredential issues").
		const line = raw.includes("\n") ? raw.replace(/[ \t]*\r?\n[\s]*/g, " ") : raw;
		const heading = AGENT_WIDGET_HEADING_RE.exec(line);
		if (heading) return clampLineWidth(` ${paintStatusDot(palette().TOOL_STATUS_SUCCESS)} Agents`, width);
		const item = AGENT_WIDGET_ITEM_RE.exec(line);
		if (item) {
			const rest = item[4].replace(AGENT_WIDGET_STATUS_GLYPH_RE, `$1${STATUS_DOT_BOLD}●$2`);
			return clampLineWidth(` ${BRANCH_INDENT}${branchGlyph(item[2] as "├" | "└")} ${rest}`, width);
		}
		const activity = AGENT_WIDGET_ACTIVITY_RE.exec(line);
		if (activity) {
			const bar = activity[2] === "│" ? branchGlyph("│") : " ";
			const dim = safeFgAnsi(renderTheme(), "dim") ?? palette().FG_DIM;
			return clampLineWidth(` ${BRANCH_INDENT}${bar}   ${dim}${stripAnsi(activity[5])}${TRANSPARENT_RESET}`, width);
		}
		return line;
	});
}

export function isSubagentNotificationMessage(message: unknown): boolean {
	const candidate = message as Record<string, unknown> | undefined;
	return candidate?.customType === "subagent-notification";
}

function isSubagentHeaderLine(line: string): boolean {
	return /^[✓✔✗■●]\s+/.test(stripAnsi(line).trimStart());
}

function isSubagentDetailLine(line: string): boolean {
	const plain = stripAnsi(line).trimStart();
	return plain.startsWith("⎿")
		|| plain.startsWith("transcript:")
		|| plain === "No output."
		|| /^(?:Done|Wrapped up|Stopped|Error:|Aborted)\b/.test(plain);
}

function cleanSubagentDetailLine(line: string): string {
	const markerIndex = line.indexOf("⎿");
	if (markerIndex !== -1) {
		const prefixAnsi = (line.slice(0, markerIndex).match(ANSI_RE) ?? []).join("");
		return `${prefixAnsi}${line.slice(markerIndex + 1).replace(/^\s+/, "")}`;
	}
	return line
		.replace(/^((?:\x1b\[[0-9;]*m)*)\s{2}/, "$1")
		.replace(/^\s{2}/, "");
}

function formatSubagentNotificationGroup(lines: string[]): string[] {
	if (lines.length === 0) return [];
	const header = normalizeLeadingCheckGlyph(lines[0]);
	const rest = lines.slice(1);
	const detailStart = rest.findIndex(isSubagentDetailLine);
	if (detailStart === -1) {
		return [header, ...rest];
	}

	const metadata = rest.slice(0, detailStart);
	const detailLines = rest.slice(detailStart).map(cleanSubagentDetailLine).filter((line) => stripAnsi(line).trim().length > 0);
	const formattedDetails = withFinalBranchBlock(detailLines.join("\n"), undefined as any).split("\n").filter((line) => line.length > 0);
	return [header, ...metadata, ...formattedDetails];
}

function splitSubagentNotificationGroups(lines: string[]): string[][] {
	const groups: string[][] = [];
	let current: string[] = [];
	for (const line of lines) {
		if (isSubagentHeaderLine(line) && current.length > 0) {
			groups.push(current);
			current = [line];
		} else {
			current.push(line);
		}
	}
	if (current.length > 0) groups.push(current);
	return groups;
}

export function frameToolLikeLines(lines: string[], width: number): string[] {

	const safeWidth = Math.max(1, width);
	const core = trimRenderedBlankLines(lines).map((line) => clampLineWidth(line, safeWidth));
	if (core.length === 0 || backgroundMode() === "default") return core;
	const spacerLine = " ".repeat(safeWidth);
	if (backgroundMode() === "outlines") {
		return [spacerLine, borderLine(safeWidth), ...core, borderLine(safeWidth)];
	}
	return [spacerLine, ...core];
}

export function formatSubagentNotification(lines: string[], width: number): string[] {
	const core = trimRenderedBlankLines(lines).map(normalizeLeadingCheckGlyph);
	if (core.length === 0) return lines;
	const formatted = splitSubagentNotificationGroups(core).flatMap((group, index) => {
		const groupLines = formatSubagentNotificationGroup(group);
		return index === 0 ? groupLines : ["", ...groupLines];
	});
	const indented = formatted.map((line) => (line ? ` ${line}` : line));
	return frameToolLikeLines(indented, width);
}
