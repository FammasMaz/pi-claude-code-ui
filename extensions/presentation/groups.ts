import type { Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import {
	alignTrailingMarkedLine, brightenRenderedLine, clampLineWidth, CLIP_MARK, shortPath, splitRenderedImageBlock,
	stripAnsi, TRAILING_MARK, TRANSPARENT_RESET, trimAnsiLeft, trimAnsiLeftBy, trimRenderedBlankLines, WRAP_MARK,
} from "./ansi";
import { hidesImages, isOwnRow, isToolGroupComponent, removeImageChildren, requestComponentRender } from "./components";
import {
	claimClickHover, GROUP_HOVER_KEY, isPrimaryClick, mouseLayoutTarget, setGroupHover, setToolHover,
	toggleGroupedTools, type MouseLayoutEntry,
} from "./interaction";
import { currentThemePaletteFingerprint, currentToolBranchAnsi, palette, renderTheme, safeFgAnsi } from "./palette";
import { animation, BRANCH_INDENT, paintAgentBreatheDot, paintStatusDot, TOOL_RUN, toolOutputDetailHint, type ToolStatus } from "./tool-row";
import { packageCallCount, resultFailed } from "./tools/packages";
import { isBashFileEditTool } from "./tools/shell";
import { argText, callSentence, getToolArgSummary } from "./tools/summaries";
import { COMPONENT_PARENT, TOOL_GROUP, viewConfig } from "../session/config";
import { mouse } from "../session/mouse";
import { backgroundMode, inView } from "../session/scope";
import { getToolName, isAgentFamilyToolName, toolDisplayName } from "../shared/tool-names";

function getToolStatusForGroup(tool: any): ToolStatus {
	if (tool?.result?.isError) return "error";
	if (tool?.result && tool?.isPartial !== true) return resultFailed(getToolName(tool), tool.result) ? "error" : "success";
	// Only in-flight tools that actually started this agent run count as pending.
	// History rows reconstructed without a matching toolResult stay isPartial=true
	// forever; treating them as pending made interrupted tools blink again on resume.
	const clock = animation();
	if (clock && tool?.isPartial === true && tool.executionStarted === true && tool.rendererState?.[TOOL_RUN] === clock.run) {
		return "pending";
	}
	return "success";
}

function statusText(status: ToolStatus, count: number): string {
	const colors = palette();
	const label = status === "success" ? "done" : status === "error" ? "failed" : "running";
	const color = status === "success" ? colors.TOOL_STATUS_SUCCESS : status === "error" ? colors.TOOL_STATUS_ERROR : colors.TOOL_STATUS_PENDING;
	return `${color}${count}${TRANSPARENT_RESET} ${label}`;
}

function countToolStatuses(tools: any[]): Record<ToolStatus, number> {
	return tools.reduce((counts, tool) => {
		counts[getToolStatusForGroup(tool)]++;
		return counts;
	}, { pending: 0, success: 0, error: 0 } as Record<ToolStatus, number>);
}

function formatToolGroupCounts(tools: any[]): string {
	const counts = countToolStatuses(tools);
	const parts: string[] = [];
	if (counts.pending) parts.push(statusText("pending", counts.pending));
	if (counts.success) parts.push(statusText("success", counts.success));
	if (counts.error) parts.push(statusText("error", counts.error));
	return parts.join(`${TRANSPARENT_RESET} • `);
}

function getGroupedToolName(tools: any[]): string | undefined {
	const first = getToolName(tools[0]);
	return tools.every((tool) => getToolName(tool) === first) ? first : undefined;
}

function getToolGroupLabel(tools: any[]): string {
	const sameName = getGroupedToolName(tools);
	return sameName ? toolDisplayName(sameName) : "Multiple Tools";
}

function groupStatusLight(status: ToolStatus, options?: { agentBreathe?: boolean }): string {
	const colors = palette();
	const color = status === "success" ? colors.TOOL_STATUS_SUCCESS : status === "error" ? colors.TOOL_STATUS_ERROR : colors.TOOL_STATUS_PENDING;
	if (status === "pending") {
		// Prefer the shared blink phase over wall-clock so group lights stay in sync
		// with the session timer (and Agent breathe). Space keeps column alignment.
		if (options?.agentBreathe) return paintAgentBreatheDot(colors.TOOL_STATUS_SUCCESS);
		return (animation()?.phase ?? 0) % 2 === 0 ? paintStatusDot(colors.TOOL_STATUS_SUCCESS) : " ";
	}
	return paintStatusDot(color);
}

function formatElapsedSeconds(ms: number): string {
	const secs = Math.max(0, Math.round(ms / 1000));
	return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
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
	const summaries = tools.map(getToolArgSummary);
	return summaries[0] && summaries.every((summary) => summary === summaries[0])
		? summaries[0]
		: "";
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

function isChromeOnlyLine(line: string): boolean {
	const plain = stripAnsi(line).trim();
	return plain.length === 0 || /^[─━╭╮╰╯┌┐└┘│├┤┬┴┼\s]+$/.test(plain);
}

function stripToolChrome(lines: string[]): string[] {
	return trimRenderedBlankLines(lines).filter((line) => !isChromeOnlyLine(line));
}

function stripLeadingToolStatus(line: string): string {
	// Drop the single-cell status marker so group rows can re-prefix a fresh light.
	// Include Agent breathe glyphs (·) and the blank off-phase (space) so the title
	// never keeps a leftover marker that shifts when size changes.
	return line.replace(
		/^((?:\x1b\[[0-9;]*m|[ \t]|[├└│─])*)(?:\x1b\[[0-9;]*m)*(?:[●○✗■⬤•·]| )(?:\x1b\[[0-9;]*m)*\s+/,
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
		return line.replaceAll(WRAP_MARK, "").replaceAll(CLIP_MARK, "");
	}
	const summary = getToolArgSummary(tool);
	const label = toolDisplayName(getToolName(tool));
	return `${label}${summary ? ` ${summary}` : ""}`;
}

function getCompactToolLine(tool: any, width: number, showTrailing = true): string {
	let content = removeGroupedToolPrefix(getToolCallLine(tool));
	if (!showTrailing) content = content.split(TRAILING_MARK, 1)[0] ?? content;
	return alignTrailingMarkedLine(content || getToolName(tool), width);
}

function stripReadRangeFromToolLine(line: string): string {
	return line.replace(
		/\s+(?:\x1b\[[0-9;]*m)*\((?:offset|limit)=\d+(?:,\s*(?:offset|limit)=\d+)*\)(?=(?:\x1b\[[0-9;]*m)*$)/,
		"",
	);
}

/** Calls that all say the same: the first one, and how many there are. */
function repeatedCallLine(tools: any[], width: number): string {
	if (tools.length === 1) return getCompactToolLine(tools[0], width);
	const counts = countToolStatuses(tools);
	const attentionCounts = counts.pending > 0 || counts.error > 0
		? ` • ${formatToolGroupCounts(tools)}`
		: "";
	const suffix = ` ${palette().FG_DIM}×${tools.length}${TRANSPARENT_RESET}${attentionCounts}`;
	const firstLine = getCompactToolLine(tools[0], Math.max(1, width - visibleWidth(suffix)), false);
	const sharedLine = getToolName(tools[0]) === "read" ? stripReadRangeFromToolLine(firstLine) : firstLine;
	return clampLineWidth(`${sharedLine}${suffix}`, width);
}

/**
 * A tool row's own left padding: the column of its status dot. Measured from where the label
 * starts (two columns after the dot), because a running row's dot blinks and its off phase is
 * a space; counting leading spaces gave 1 or 3 and made the lines below jump sideways.
 */
export function toolRowPad(firstLine: string): number {
	const lead = /^[ ●•·]*/.exec(stripAnsi(firstLine))?.[0].length ?? 0;
	return Math.max(0, lead - 2);
}

function getExpandedToolGroupLines(tool: any, textLines: string[], groupedLabel?: string): string[] {
	const rendered = stripToolChrome(textLines);
	// The header loses its marker and padding; the lines below lose only the padding, so the
	// child's └ and the output under it keep their indent.
	const childPad = toolRowPad(rendered[0] ?? "");
	const lines = rendered.map((line, index) =>
		index === 0 ? removeGroupedToolPrefix(line, groupedLabel) : trimAnsiLeftBy(line, childPad),
	);
	return lines.length > 0 ? lines : [`${palette().FG_DIM}${String(tool?.toolName ?? "tool")}${TRANSPARENT_RESET}`];
}

function branchPrefix(index: number, total: number, theme?: Theme): string {
	// Bare tee/corner only — no horizontal ─ arm.
	const branch = index === total - 1 ? "└" : "├";
	const rule = currentToolBranchAnsi(theme);
	return ` ${BRANCH_INDENT}${rule}${branch}${TRANSPARENT_RESET} `;
}

function branchContinuation(index: number, total: number, theme?: Theme): string {
	const rule = currentToolBranchAnsi(theme);
	// Match lead width of ` X ` (3 cols of structure + spaces handled outside).
	return index === total - 1 ? `   ${BRANCH_INDENT}` : ` ${BRANCH_INDENT}${rule}│${TRANSPARENT_RESET} `;
}

function formatBranchedToolLines(
	lines: string[],
	index: number,
	total: number,
	width: number,
	status: ToolStatus,
	options?: { agentBreathe?: boolean },
): string[] {
	const output: string[] = [];
	const content = lines.filter((line) => stripAnsi(line).trim().length > 0);
	const safeContent = content.length > 0 ? content : [""];
	const light = groupStatusLight(status, options);
	for (let lineIndex = 0; lineIndex < safeContent.length; lineIndex++) {
		const line = safeContent[lineIndex];
		// Always strip any leftover status marker from the child call line before
		// re-prefixing. Agent breathe used · which the old stripper missed, so the
		// title walked sideways as size changed inside groups.
		const body = lineIndex === 0 ? removeGroupedToolPrefix(line) : line;
		const prefix = lineIndex === 0 ? `${branchPrefix(index, total)}${light} ` : `${branchContinuation(index, total)}`;
		output.push(clampLineWidth(`${prefix}${body}`, width));
	}
	return output;
}

const NON_GROUPABLE_TOOL_NAMES = new Set(["edit", "write", "apply_patch"]);

export function isGroupableTool(value: unknown): value is InstanceType<typeof ToolExecutionComponent> {
	return isOwnRow(value) && !NON_GROUPABLE_TOOL_NAMES.has(getToolName(value)) && !isBashFileEditTool(value);
}

/**
 * Live rows join a group as soon as they appear, before their arguments have streamed in.
 * When a bash row turns out to be a file edit, take it back out: the calls before it stay
 * grouped, the edit gets its own row, and the calls after it form a new group.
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
		if (members.length === 0) return [];
		if (members.length === 1) {
			members[0][COMPONENT_PARENT] = parent;
			return members;
		}
		const next = new ToolGroupComponent();
		next.expanded = expanded;
		for (const member of members) next.addTool(member);
		(next as any)[COMPONENT_PARENT] = parent;
		return [next];
	};
	tool[COMPONENT_PARENT] = parent;
	children.splice(groupIndex, 1, ...piece(tools.slice(0, at)), tool, ...piece(tools.slice(at + 1)));
	try {
		tool.ui?.requestRender?.();
	} catch { /* noop */ }
}

export class ToolGroupComponent extends Container {
	readonly [TOOL_GROUP] = true;
	private tools: any[] = [];
	get toolUI() { return this.tools[0]?.ui; }
	expanded = false;
	private groupLayout?: { width: number; children: MouseLayoutEntry[] };
	// Memoize full group output. Grouped history is the long-chat bottleneck:
	// each warm frame used to re-render every child tool, re-branch lines, and
	// re-clamp every row even when nothing changed.
	private cache?: { width: number; epoch: number; mode: string; expanded: boolean; lines: string[] };
	private paletteFingerprint?: string;
	/** When the group's current run started, for the "· 3s" on a running header. */
	private runStartedAt?: number;

	addTool(tool: any): void {
		this.tools.push(tool);
		setToolHover(tool, false);
		const state = mouse.screens.get(tool.ui?.terminal ?? tool.ui);
		if (state && state.hover?.owner === tool) state.hover = undefined;
		tool[COMPONENT_PARENT] = this;
		if (hidesImages(tool)) removeImageChildren(tool);
		// Don't cascade invalidate into every child — only drop our own cache.
		// Child tools already rebuild via their own updateDisplay path.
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
		// Parent/group invalidation should NOT force every child tool through
		// updateDisplay() (which re-runs call/result renderers). Drop our memo
		// only; children keep their own ToolText/TOOL_RENDER_CACHE entries and
		// recompute only when their content actually changes.
		this.cache = undefined;
		// Exception: a theme switch (Pi calls ui.invalidate()) changes colors the
		// child renderers baked into their text, so those must re-run once.
		// (Child invalidation re-enters here via clearToolRenderCache; the palette is
		// recorded first so that re-entry is a no-op.)
		const palette = inView(viewConfig(this), currentThemePaletteFingerprint);
		if (palette === undefined || palette === this.paletteFingerprint) return;
		const changed = this.paletteFingerprint !== undefined;
		this.paletteFingerprint = palette;
		if (changed) for (const tool of this.tools) tool?.invalidate?.();
	}

	handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const groupTarget = () => ({
			component: this, originX: event.screenX - event.x, originY: event.screenY - event.y,
			width: event.width, height: event.height,
		});
		const target = mouseLayoutTarget(this.groupLayout, event);
		// The whole group is one click target: any of its lines toggles all of its calls, so a
		// group is never left half open (which made the next click on it re-expand instead of
		// collapse). Hover lights up the group's sentence wherever the pointer is on it.
		if (event.type === "move") {
			const header = this.groupLayout?.children.find((entry) => !entry.component);
			const row = target ? (header?.top ?? target.top) : -1;
			claimClickHover(this, silent => { if (setGroupHover(this, -1) && !silent) requestComponentRender(this); });
			return setGroupHover(this, row) ? { handled: true, render: true, target: groupTarget() } : undefined;
		}
		if (isPrimaryClick(event) && target) {
			return toggleGroupedTools(this, this.tools, event) ? { handled: true, target: groupTarget() } : undefined;
		}
		return undefined;
	}

	render(width: number): string[] {
		return inView(viewConfig(this), () => this.renderGroup(width));
	}

	private renderGroup(width: number): string[] {
		if (this.tools.length === 0) {
			this.groupLayout = { width, children: [] };
			return [];
		}
		const safeWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
		// Remember the palette this group was drawn with (see invalidate()).
		if (this.paletteFingerprint === undefined) this.paletteFingerprint = currentThemePaletteFingerprint();
		// Settled groups with a valid memo skip ALL child walks. Child mutations drop
		// it via clearToolRenderCache → invalidate().
		const { cache } = this;
		const valid = cache && cache.width === safeWidth && cache.epoch === palette().epoch
			&& cache.mode === backgroundMode() && cache.expanded === this.expanded;
		return applyGroupHover(valid ? cache.lines : this.drawGroup(safeWidth), this.groupLayout, (this as any)[GROUP_HOVER_KEY]);
	}

	private drawGroup(width: number): string[] {
		const counts = countToolStatuses(this.tools);
		const running = counts.pending > 0;
		this.runStartedAt = running ? this.runStartedAt ?? Date.now() : undefined;
		const blocks: { component?: any; lines: string[] }[] = [{ lines: this.headerLines(width, counts) }];
		if (this.expanded) {
			const label = getGroupedToolName(this.tools) && getToolGroupLabel(this.tools);
			this.tools.forEach((tool, index) => blocks.push({ component: tool, lines: this.callLines(tool, index, width, label) }));
		}

		const lines: string[] = [], children: MouseLayoutEntry[] = [];
		for (const block of blocks) {
			children.push({ component: block.component, height: block.lines.length, top: lines.length });
			lines.push(...block.lines);
		}
		this.groupLayout = { width, children };
		// Only memoize fully-settled groups. Pending groups must recompute so
		// blink dots and live partial child content stay fresh. Long chats are
		// almost entirely settled history, which is the expensive warm path.
		this.cache = running ? undefined : { width, epoch: palette().epoch, mode: backgroundMode(), expanded: this.expanded, lines };
		return lines;
	}

	private headerLines(width: number, counts: Record<ToolStatus, number>): string[] {
		const running = counts.pending > 0;
		const pendingTools = this.tools.filter((tool) => getToolStatusForGroup(tool) === "pending");
		// Group header breathes only when every pending member is Agent-family;
		// mixed groups keep the ordinary on/off light.
		const agentBreathe = pendingTools.length > 0 && pendingTools.every((tool) => isAgentFamilyToolName(getToolName(tool)));
		const light = groupStatusLight(counts.error > 0 ? "error" : running ? "pending" : "success", { agentBreathe });
		const groupedName = getGroupedToolName(this.tools);
		if (!this.expanded && getRepeatedToolSubject(this.tools, groupedName)) {
			const call = repeatedCallLine(this.tools, Math.max(1, width - 3));
			return [clampLineWidth(` ${light} ${call}${toolOutputDetailHint(false, true)}`, width)];
		}

		// One plain sentence instead of a list of every call: "Read 2 files, ran 1 shell
		// command". While running: "Reading 2 files, running 1 shell command… · 3s", with
		// the call in progress underneath. ctrl+o (or a click) shows every call.
		const colors = palette();
		const sentence = callSentence(this.tools.map((tool) => ({ name: getToolName(tool), count: packageCallCount(getToolName(tool), tool.args) })), running);
		const elapsed = this.runStartedAt === undefined ? "" : `…${colors.FG_DIM} · ${formatElapsedSeconds(Date.now() - this.runStartedAt)}${TRANSPARENT_RESET}`;
		const failed = counts.error > 0 ? ` ${colors.TOOL_STATUS_ERROR}· ${counts.error} failed${TRANSPARENT_RESET}` : "";
		const summary = ` ${light} ${sentence}${elapsed}${failed}${toolOutputDetailHint(this.expanded, true)}`;
		const lines = [" ".repeat(width), clampLineWidth(summary, width)];
		const active = pendingTools.at(-1);
		if (active && !this.expanded) {
			// The call in progress, without the live "(N lines)" count.
			const call = stripAnsi(getCompactToolLine(active, Math.max(1, width - 3), false))
				.trim()
				.replace(/\s+\(\d+ lines?\)$/, "");
			const dim = safeFgAnsi(renderTheme(), "dim") ?? colors.FG_DIM;
			lines.push(clampLineWidth(` ${BRANCH_INDENT}${currentToolBranchAnsi()}└${TRANSPARENT_RESET} ${dim}${call}${TRANSPARENT_RESET}`, width));
		}
		return lines;
	}

	private callLines(tool: any, index: number, width: number, groupedLabel: string | undefined): string[] {
		// The blank rows of an image are the room it takes.
		const { textLines, imageLines } = splitRenderedImageBlock(tool.render(Math.max(1, width - 6 - BRANCH_INDENT.length)));
		const branched = formatBranchedToolLines(
			getExpandedToolGroupLines(tool, textLines, groupedLabel),
			index,
			this.tools.length,
			width,
			getToolStatusForGroup(tool),
			{ agentBreathe: isAgentFamilyToolName(getToolName(tool)) },
		);
		return [...branched, ...imageLines].map((line) => clampLineWidth(line, width));
	}
}

function applyGroupHover(lines: string[], layout: { children: MouseLayoutEntry[] } | undefined, hoverStart: unknown): string[] {
	if (typeof hoverStart !== "number" || hoverStart < 0 || !layout) return lines;
	const entry = layout.children.find((candidate) => candidate.top === hoverStart);
	if (!entry) return lines;
	const rendered = lines.slice();
	// A group's header is a blank line, its sentence, and (while running) the call in progress.
	const line = entry.top + (entry.component ? 0 : Math.min(1, Math.max(0, entry.height - 1)));
	if (line < rendered.length) rendered[line] = brightenRenderedLine(rendered[line]);
	return rendered;
}
