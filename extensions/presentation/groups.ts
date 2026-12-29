import type { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import {
	alignTrailingMarkedLine, brightenRenderedLine, clampLineWidth, CLIP_MARK, isBlankLine, shortPath, splitRenderedImageBlock,
	stripAnsi, TRAILING_MARK, TRANSPARENT_RESET, trimAnsiLeft, trimAnsiLeftBy, trimRenderedBlankLines, WRAP_MARK, drawableText, singleLine, withinTerminal,
} from "./ansi";
import { isOwnRow, isToolGroupComponent, requestComponentRender } from "./components";
import { claimClickHover, isPrimaryClick, keepClickedRowInPlace, setToolHover } from "./interaction";
import { currentToolBranchAnsi, palette, renderTheme, safeFgAnsi } from "./palette";
import { animation, BRANCH_INDENT, callStatus, paintAgentBreatheDot, paintStatusDot, toolOutputDetailHint, type ToolStatus } from "./tool-row";
import { packageCallCount } from "./tools/packages";
import { isBashFileEditTool } from "./tools/shell";
import { argText, callSentence, getToolArgSummary } from "./tools/summaries";
import { COMPONENT_PARENT, TOOL_GROUP, viewConfig } from "../session/config";
import { mouse } from "../session/mouse";
import { backgroundMode, inView, terminalOpensLinks } from "../session/scope";
import { formatDuration } from "../shared/duration";
import { getToolName, isAgentFamilyToolName, toolDisplayName } from "../shared/tool-names";

const statusOf = (tool: any): ToolStatus => callStatus({
	isPartial: tool.isPartial, executionStarted: tool.executionStarted, isError: tool.result?.isError === true, state: tool.rendererState,
});

function statusColor(status: ToolStatus): string {
	const colors = palette();
	if (status === "success") return colors.TOOL_STATUS_SUCCESS;
	return status === "error" ? colors.TOOL_STATUS_ERROR : colors.TOOL_STATUS_PENDING;
}

/** "1 running • 2 done • 1 failed". Calls that have not begun are none of these. */
function describeStatuses(statuses: ToolStatus[]): string {
	return ([["pending", "running"], ["success", "done"], ["error", "failed"]] as const).flatMap(([status, label]) => {
		const count = statuses.filter((other) => other === status).length;
		return count > 0 ? `${statusColor(status)}${count}${TRANSPARENT_RESET} ${label}` : [];
	}).join(`${TRANSPARENT_RESET} • `);
}

function getGroupedToolName(tools: any[]): string | undefined {
	const first = getToolName(tools[0]);
	return tools.every((tool) => getToolName(tool) === first) ? first : undefined;
}

function getToolGroupLabel(tools: any[]): string {
	const sameName = getGroupedToolName(tools);
	return sameName ? toolDisplayName(sameName) : "Multiple Tools";
}

/** `blinks`: only the latest few of the running calls do; earlier ones show a steady muted dot. */
function groupStatusLight(status: ToolStatus, isAgent: boolean, blinks = true): string {
	if (status !== "pending") return paintStatusDot(statusColor(status));
	if (!blinks) return paintStatusDot(statusColor("pending"));
	const color = statusColor("success");
	if (isAgent) return paintAgentBreatheDot(color);
	return (animation()?.phase ?? 0) % 2 === 0 ? paintStatusDot(color) : " ";
}

function getRepeatedToolSubject(tools: any[], groupedName: string | undefined): string {
	// Scripts may begin alike and still do different things.
	if (!groupedName || groupedName === "codemode" || tools.length === 0) return "";
	if (groupedName === "read") {
		const paths = tools.map((tool) => argText(tool?.args?.path));
		if (paths[0] && paths.every((path) => path === paths[0])) {
			return shortPath(tools[0]?.cwd ?? process.cwd(), paths[0]);
		}
	}
	const summary = getToolArgSummary(tools[0]);
	return summary && tools.every((tool) => getToolArgSummary(tool) === summary) ? summary : "";
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripGroupedToolLabel(line: string, label: string | undefined): string {
	if (!label) return line;
	const ansi = "(?:\\x1b\\[[0-9;]*m)*";
	const pattern = new RegExp(`^(${ansi})${escapeRegex(label)}(${ansi})\\s+`);
	return line.replace(pattern, "$1$2");
}

function stripLeadingToolStatus(line: string): string {
	// A light may be off, which leaves a space; at very narrow widths it may be followed directly by an ellipsis.
	return line.replace(
		/^((?:\x1b\[[0-9;]*m|[ \t]|[├└│─])*)(?:\x1b\[[0-9;]*m)*(?:[●○✗■⬤•·]| )(?:\x1b\[[0-9;]*m)*(?:\s+|(?=\.{3}|…))/,
		"$1",
	);
}

function removeGroupedToolPrefix(line: string, groupedLabel?: string): string {
	return trimAnsiLeft(stripGroupedToolLabel(trimAnsiLeft(stripLeadingToolStatus(line)), groupedLabel));
}

function getToolCallLine(tool: any): string {
	const value = (tool as any)?.callRendererComponent?.value;
	if (typeof value === "string" && value.trim()) {
		const line = value.split("\n").find((line) => stripAnsi(line).trim()) ?? value;
		return drawableText(line.replaceAll(WRAP_MARK, "").replaceAll(CLIP_MARK, ""));
	}
	const summary = getToolArgSummary(tool);
	const label = toolDisplayName(getToolName(tool));
	return singleLine(`${label}${summary ? ` ${summary}` : ""}`);
}

function getCompactToolLine(tool: any, width: number, showTrailing = true, trim = (line: string) => line): string {
	let content = removeGroupedToolPrefix(getToolCallLine(tool));
	if (!showTrailing) content = content.split(TRAILING_MARK, 1)[0] ?? content;
	return alignTrailingMarkedLine(trim(content) || getToolName(tool), width);
}

function stripReadRangeFromToolLine(line: string): string {
	return line.replace(
		/\s+(?:\x1b\[[0-9;]*m)*\((?:offset|limit)=\d+(?:,\s*(?:offset|limit)=\d+)*\)(?=(?:\x1b\[[0-9;]*m)*$)/,
		"",
	);
}

/** Of a call that is cut to make room for the hint. In a narrow window what was called tells more. */
const MIN_CALL_WIDTH = 20;

/** Calls that all say the same: the first one, and how many there are. */
function repeatedCallLine(tools: any[], statuses: ToolStatus[], width: number): string {
	const attentionCounts = statuses.includes("pending") || statuses.includes("error") ? ` • ${describeStatuses(statuses)}` : "";
	const suffix = ` ${palette().FG_DIM}×${tools.length}${TRANSPARENT_RESET}${attentionCounts}`;
	const hint = toolOutputDetailHint(false, true), room = width - visibleWidth(suffix), besideHint = room - visibleWidth(hint);
	const call = getCompactToolLine(tools[0], Math.max(1, besideHint < MIN_CALL_WIDTH ? room : besideHint), false, getToolName(tools[0]) === "read" ? stripReadRangeFromToolLine : undefined);
	return `${call}${suffix}${visibleWidth(call) > besideHint ? "" : hint}`;
}

/** The column of a tool row's light, found by the label two columns after it: a light that blinks is a space at times. */
export function toolRowPad(firstLine: string): number {
	const lead = /^[ ●•·]*/.exec(stripAnsi(firstLine))?.[0].length ?? 0;
	return Math.max(0, lead - 2);
}

function getExpandedToolGroupLines(tool: any, textLines: string[], groupedLabel?: string): string[] {
	const [first = "", ...rest] = trimRenderedBlankLines(textLines);
	const afterDot = trimAnsiLeft(stripLeadingToolStatus(first));
	let call = removeGroupedToolPrefix(first, groupedLabel);
	// The lines below the first one keep their indent, except for the padding of the row.
	const childPad = toolRowPad(first);
	let tail = rest.map((line) => trimAnsiLeftBy(line, childPad));
	// At very narrow widths only the status dot may fit on the first line, pushing the label to the next line.
	if (isBlankLine(afterDot) && tail.length > 0 && !/^[├└│]/.test(stripAnsi(tail[0]).trimStart())) {
		call = trimAnsiLeft(stripGroupedToolLabel(trimAnsiLeft(tail[0]), groupedLabel));
		tail = tail.slice(1);
	}
	// A call without a summary has nothing but its label.
	return [isBlankLine(call) ? toolDisplayName(getToolName(tool)) : call, ...tail];
}

function branchPrefix(index: number, total: number): string {
	const branch = index === total - 1 ? "└" : "├";
	const rule = currentToolBranchAnsi();
	return ` ${BRANCH_INDENT}${rule}${branch}${TRANSPARENT_RESET} `;
}

function branchContinuation(index: number, total: number): string {
	const rule = currentToolBranchAnsi();
	return index === total - 1 ? `   ${BRANCH_INDENT}` : ` ${BRANCH_INDENT}${rule}│${TRANSPARENT_RESET} `;
}

function formatBranchedToolLines(lines: string[], index: number, total: number, width: number, light: string): string[] {
	return lines.map((line, at) =>
		clampLineWidth(`${at === 0 ? `${branchPrefix(index, total)}${light} ` : branchContinuation(index, total)}${line}`, width));
}

const NON_GROUPABLE_TOOL_NAMES = new Set(["edit", "write", "apply_patch"]);

export function isGroupableTool(value: unknown): value is InstanceType<typeof ToolExecutionComponent> {
	return isOwnRow(value) && !NON_GROUPABLE_TOOL_NAMES.has(getToolName(value)) && !isBashFileEditTool(value);
}

/**
 * Rows join a group as soon as they appear, before Pi knows their arguments. A command that turns out to edit files gets
 * a row of its own, between the calls before and after it.
 */
export function ejectToolFromGroup(tool: any): void {
	const group = tool?.[COMPONENT_PARENT];
	if (!isToolGroupComponent(group)) return;
	const parent = (group as any)[COMPONENT_PARENT];
	const children = parent?.children;
	if (!Array.isArray(children)) return;
	const groupIndex = children.indexOf(group);
	if (groupIndex === -1) return;
	const expanded = (group as any).expanded === true;
	const tools = (group as any).releaseTools() as any[];
	const at = tools.indexOf(tool);
	if (at === -1) return;
	const piece = (members: any[]): any[] => {
		if (members.length > 1) return [groupTools(parent, members, expanded)];
		for (const member of members) member[COMPONENT_PARENT] = parent;
		return members;
	};
	tool[COMPONENT_PARENT] = parent;
	children.splice(groupIndex, 1, ...piece(tools.slice(0, at)), tool, ...piece(tools.slice(at + 1)));
	try {
		tool.ui?.requestRender?.();
	} catch { /* noop */ }
}

export function groupTools(parent: any, tools: any[], expanded: boolean): ToolGroupComponent {
	// A command makes groups anew too, and does not run in the view.
	const group = inView(viewConfig(parent) ?? viewConfig(tools[0]), () => new ToolGroupComponent());
	group.expanded = expanded;
	for (const tool of tools) group.addTool(tool);
	(group as any)[COMPONENT_PARENT] = parent;
	return group;
}

const currentLook = (): string => `${palette().epoch} ${terminalOpensLinks()}`;

export class ToolGroupComponent extends Container {
	readonly [TOOL_GROUP] = true;
	private tools: any[] = [];
	get toolUI() { return this.tools[0]?.ui; }
	expanded = false;
	private size = { width: 0, height: 0 };
	private hovered = false;
	/** Only of a group whose calls have all ended. Most of a long chat is such groups. */
	private cache?: { width: number; epoch: number; mode: string; expanded: boolean; lines: string[] };
	/** What the calls were last drawn for. */
	private drawnLook = currentLook();
	/** When the group's current run started, for the "· 3s" on a running header. */
	private runStartedAt?: number;

	addTool(tool: any): void {
		this.tools.push(tool);
		setToolHover(tool, false);
		const state = mouse.screens.get(tool.ui?.terminal ?? tool.ui);
		if (state && state.hover?.owner === tool) state.hover = undefined;
		tool[COMPONENT_PARENT] = this;
		// One left open in a closed group would keep its image and turn the next click around.
		if ((tool.expanded === true) !== this.expanded) tool.setExpanded?.(this.expanded);
		this.cache = undefined;
	}

	refreshDetail(): void {
		for (const tool of this.tools) tool.invalidate();
	}

	releaseTools(): any[] {
		const tools = this.tools;
		this.tools = [];
		this.cache = undefined;
		return tools;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded && this.tools.every((tool) => tool.expanded === expanded)) return;
		this.expanded = expanded;
		for (const tool of this.tools) tool.setExpanded?.(expanded);
		this.cache = undefined;
	}

	invalidate(): void {
		this.cache = undefined;
		// The calls draw themselves anew when something about them changes. Only what Pi invalidates everything for is
		// news to them: another theme, whose colors are in their text, or a mode in which the terminal opens no links.
		const look = inView(viewConfig(this), currentLook);
		if (look === this.drawnLook) return;
		// First, since each call that is invalidated comes back here.
		this.drawnLook = look;
		for (const tool of this.tools) tool.invalidate();
	}

	handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const groupTarget = () => ({
			component: this, originX: event.screenX - event.x, originY: event.screenY - event.y,
			width: event.width, height: event.height,
		});
		const inside = event.width === this.size.width && event.y >= 0 && event.y < Math.min(event.height, this.size.height);
		// The whole group is one target. If its calls opened one by one, the next click could not tell what to do.
		if (event.type === "move") {
			claimClickHover(this, silent => { if (this.setHover(false) && !silent) requestComponentRender(this); });
			return this.setHover(inside) ? { handled: true, render: true, target: groupTarget() } : undefined;
		}
		return isPrimaryClick(event) && inside ? { ...this.toggle(event), target: groupTarget() } : undefined;
	}

	private setHover(hovered: boolean): boolean {
		if (this.hovered === hovered) return false;
		this.hovered = hovered;
		return true;
	}

	toggle(event: TuiMouseEvent): { handled: true } {
		const expanding = !this.tools.some((tool) => tool.expanded === true), ui = this.toolUI;
		keepClickedRowInPlace(ui, expanding, this, event);
		this.setExpanded(expanding);
		ui?.requestRender?.();
		return { handled: true };
	}

	render(width: number): string[] {
		return inView(viewConfig(this), () => this.renderGroup(width));
	}

	private renderGroup(width: number): string[] {
		if (this.tools.length === 0) {
			this.size = { width, height: 0 };
			return [];
		}
		const safeWidth = Math.max(1, Math.floor(width));
		const { cache } = this;
		const valid = cache && cache.width === safeWidth && cache.epoch === palette().epoch
			&& cache.mode === backgroundMode() && cache.expanded === this.expanded;
		const lines = valid ? cache.lines : this.drawGroup(safeWidth);
		this.size = { width, height: lines.length };
		if (!this.hovered) return lines;
		// Above its sentence a group has an empty line, but not above calls that are all the same.
		const title = isBlankLine(lines[0]) ? 1 : 0;
		const lit = lines.slice();
		lit[title] = brightenRenderedLine(lit[title]);
		return lit;
	}

	private drawGroup(width: number): string[] {
		const statuses = this.tools.map(statusOf);
		const running = statuses.includes("pending");
		this.runStartedAt = running ? this.runStartedAt ?? Date.now() : undefined;
		const lines = this.headerLines(width, statuses);
		if (this.expanded) {
			const label = getGroupedToolName(this.tools) && getToolGroupLabel(this.tools);
			this.tools.forEach((tool, index) => {
				// Not spread into push: a call can have more lines than a function takes arguments.
				for (const line of this.callLines(tool, index, width, statuses[index], label)) lines.push(line);
			});
		}
		this.cache = running || statuses.includes("idle") ? undefined : { width, epoch: palette().epoch, mode: backgroundMode(), expanded: this.expanded, lines };
		return lines;
	}

	private headerLines(width: number, statuses: ToolStatus[]): string[] {
		const pendingTools = this.tools.filter((_, index) => statuses[index] === "pending");
		const status = (["error", "pending", "idle"] as const).find((one) => statuses.includes(one)) ?? "success";
		const light = groupStatusLight(status, pendingTools.every((tool) => isAgentFamilyToolName(getToolName(tool))));
		const groupedName = getGroupedToolName(this.tools);
		if (!this.expanded && getRepeatedToolSubject(this.tools, groupedName)) {
			return [clampLineWidth(` ${light} ${repeatedCallLine(this.tools, statuses, width - 3)}`, width)];
		}

		// "Read 2 files, ran 1 shell command", or "Reading 2 files, running 1 shell command… · 3s" above the call that runs.
		const colors = palette();
		const sentence = callSentence(this.tools.map((tool) => ({ name: getToolName(tool), count: packageCallCount(getToolName(tool), tool.args) })), pendingTools.length > 0 || statuses.includes("idle"));
		const elapsed = this.runStartedAt === undefined ? "" : `…${colors.FG_DIM} · ${formatDuration(Date.now() - this.runStartedAt)}${TRANSPARENT_RESET}`;
		const failures = statuses.filter((one) => one === "error").length;
		const failed = failures > 0 ? ` ${colors.TOOL_STATUS_ERROR}· ${failures} failed${TRANSPARENT_RESET}` : "";
		const summary = ` ${light} ${sentence}${elapsed}${failed}${toolOutputDetailHint(this.expanded, true)}`;
		const lines = [" ".repeat(withinTerminal(width)), clampLineWidth(summary, width)];
		const active = pendingTools.at(-1);
		if (active && !this.expanded) {
			// Without its number of lines, which changes all the time.
			const call = stripAnsi(getCompactToolLine(active, Math.max(1, width - 3), false))
				.trim()
				.replace(/\s+\(\d+ lines?\)$/, "");
			const dim = safeFgAnsi(renderTheme(), "dim") ?? colors.FG_DIM;
			lines.push(clampLineWidth(` ${BRANCH_INDENT}${currentToolBranchAnsi()}└${TRANSPARENT_RESET} ${dim}${call}${TRANSPARENT_RESET}`, width));
		}
		return lines;
	}

	private callLines(tool: any, index: number, width: number, status: ToolStatus, groupedLabel: string | undefined): string[] {
		// The blank rows of an image are the room it takes.
		const { textLines, imageLines } = splitRenderedImageBlock(tool.render(Math.max(1, width - 4 - BRANCH_INDENT.length)));
		const branched = formatBranchedToolLines(
			getExpandedToolGroupLines(tool, textLines, groupedLabel),
			index,
			this.tools.length,
			width,
			groupStatusLight(status, isAgentFamilyToolName(getToolName(tool)), tool.rendererState._blinkActive),
		);
		return [...branched, ...imageLines.map((line) => clampLineWidth(line, width))];
	}
}
