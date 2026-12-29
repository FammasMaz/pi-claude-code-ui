import { CustomMessageComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";

import type { BindMethod } from "../host/view-method";
import { formatTodoOverlayLines } from "./agents";
import {
	clampLineWidth, isTerminalImageLine, keepPanel, normalizeLeadingCheckGlyph, stripMarks, stripOuterBackgroundAnsi, TRANSPARENT_BG,
	trimAnsiRight, trimRenderedBlankLines, withinTerminal,
} from "./ansi";
import {
	activeView, isAssistantMessageComponent, isOwnRow, isSpacerComponent, isToolGroupComponent, mountedContainers,
	TOOL_RENDER_CACHE,
} from "./components";
import { groupTools, isGroupableTool } from "./groups";
import { palette } from "./palette";
import { framed, ToolText } from "./text";
import { hidesSupersededThinking, messageHasThinkingContent, projectedThoughts, SUPERSEDED_KEY } from "./thinking";
import { COMPONENT_PARENT, viewConfig } from "../session/config";
import { backgroundMode, getThinkingMode, inView, scopedView, toolGroupingEnabled } from "../session/scope";

const transparentPanel = (text: string) => TRANSPARENT_BG + text + TRANSPARENT_BG;

/** Whether every line of the row's box is as wide as asked, so that nobody has to measure thousands of them. */
const hasExactLines = (row: any, width: number): boolean =>
	width > 2 * (row.contentBox?.paddingX ?? 1) && width === withinTerminal(width)
	&& !!row.contentBox?.children?.every((child: any) => (child.child ?? child) instanceof ToolText);

/** A row in a group has neither Pi's panel nor rules around it. */
const rowMode = (row: any): ReturnType<typeof backgroundMode> => isToolGroupComponent(row[COMPONENT_PARENT]) ? "transparent" : backgroundMode();

function transparentShell(row: any, exact: boolean) {
	if (rowMode(row) === "default") return;
	const box = row.contentBox;
	const current = box?.bgFn;
	if (typeof current !== "function" || typeof box.setBgFn !== "function") return;
	box.setBgFn(transparentPanel);
	// The box has added its left margin. It would now measure the line to fill up the right one.
	const margin = " ".repeat(box.paddingX);
	if (exact) box.applyBg = (line: string, width: number) => line ? line + margin : " ".repeat(width);
	return () => {
		delete box.applyBg;
		box.setBgFn(current);
	};
}

function isIgnorableToolSeparator(value: unknown): boolean {
	if (isSpacerComponent(value)) return true;
	if (!isAssistantMessageComponent(value)) return false;
	const { lastMessage, contentContainer } = value as any;
	if (hidesSupersededThinking(value, lastMessage) && !lastMessage.content.some((block: any) => block.type === "text" && block.text.trim())) return true;
	// A message that shows its thinking is something between the tools before and after it.
	return !Array.isArray(contentContainer?.children) || contentContainer.children.every(isSpacerComponent);
}

function findPreviousToolSibling(children: any[], startIndex: number): { child: any; index: number } | undefined {
	for (let index = startIndex; index >= 0; index--) {
		const child = children[index];
		if (isIgnorableToolSeparator(child)) continue;
		return { child, index };
	}
	return undefined;
}

function releaseGroups(parent: any): any[] {
	const children = parent.children;
	const flat: any[] = [];
	for (const child of children) {
		if (!isToolGroupComponent(child)) {
			flat.push(child);
			continue;
		}
		for (const tool of child.releaseTools()) {
			tool[COMPONENT_PARENT] = parent;
			flat.push(tool);
		}
	}
	// Rows added some other way keep their place after the row before them.
	let sequence = 0;
	return flat
		.map((child) => {
			const own = child?.[ADD_SEQ_KEY];
			sequence = typeof own === "number" ? own : sequence + 1e-6;
			return { child, sequence };
		})
		.sort((a, b) => a.sequence - b.sequence)
		.map((entry) => entry.child);
}

export function ungroupActiveToolGroups(root = activeView()): void {
	for (const node of mountedContainers(root)) {
		if (!node.children.some(isToolGroupComponent)) continue;
		const ordered = releaseGroups(node);
		node.children.length = 0;
		for (const child of ordered) node.children.push(child);
	}
}

/** Order components were added in, to undo merges when the thinking mode changes. */
const ADD_SEQ_KEY = Symbol.for("pi-claude-style-tools:add-seq");
const addSequence = new WeakMap<object, number>();

function trackChild(parent: any, child: any): void {
	const sequence = (addSequence.get(parent) ?? 0) + 1;
	addSequence.set(parent, sequence);
	child[COMPONENT_PARENT] = parent;
	child[ADD_SEQ_KEY] = sequence;
}

/** A new assistant message arrived: the earlier ones are no longer the latest. */
function supersedeEarlierAssistantMessages(parent: any, latest: any): void {
	const children = parent?.children;
	if (!Array.isArray(children)) return;
	const superseded: any[] = [];
	for (let i = children.indexOf(latest) - 1; i >= 0; i--) {
		const child = children[i];
		if (!isAssistantMessageComponent(child)) continue;
		if (child[SUPERSEDED_KEY]) break; // everything before it was handled already
		child[SUPERSEDED_KEY] = true;
		superseded.push(child);
	}
	if (getThinkingMode() !== "latest") return;
	for (const message of superseded.reverse()) {
		if (!messageHasThinkingContent(message.lastMessage)) continue;
		message.invalidate?.(); // rebuilds its content without the thinking
		mergeToolRowsAcross(parent, message);
	}
}

/** Merge the tool rows on both sides of a component that no longer shows anything. */
function mergeToolRowsAcross(parent: any, separator: any): void {
	const children = parent?.children;
	if (!toolGroupingEnabled() || !Array.isArray(children)) return;
	const index = children.indexOf(separator);
	if (index < 0 || !isIgnorableToolSeparator(separator)) return;
	const previousEntry = findPreviousToolSibling(children, index - 1);
	let nextIndex = index + 1;
	while (nextIndex < children.length && isIgnorableToolSeparator(children[nextIndex])) nextIndex++;
	if (!previousEntry || nextIndex >= children.length) return;
	const previous = previousEntry.child;
	const next = children[nextIndex];
	const groupable = (value: any) => isToolGroupComponent(value) || isGroupableTool(value);
	if (!groupable(previous) || !groupable(next)) return;
	const incoming: any[] = isToolGroupComponent(next) ? next.releaseTools() : [next];
	let group: any = previous;
	if (!isToolGroupComponent(previous)) {
		children[previousEntry.index] = group = groupTools(parent, [previous], (previous as any).expanded === true);
	}
	group.setExpanded(group.expanded === true || incoming.some((tool) => tool?.expanded === true));
	for (const tool of incoming) group.addTool(tool);
	children.splice(nextIndex, 1);
}

export function refreshToolDetail(): void {
	const ui = activeView();
	for (const node of mountedContainers(ui)) {
		for (const child of node.children) {
			if (isToolGroupComponent(child)) child.refreshDetail();
			else if (child instanceof ToolExecutionComponent) child.invalidate();
		}
	}
	ui?.requestRender?.();
}

/** Restore insertion order before re-applying thinking visibility and grouping. */
export function applyThinkingModeToChats(): void {
	for (const parent of mountedContainers(activeView())) {
		const children = parent.children;
		if (!children.some(isAssistantMessageComponent)) continue;
		const ordered = releaseGroups(parent);
		for (const child of ordered) {
			if (isAssistantMessageComponent(child) && messageHasThinkingContent(child.lastMessage)) child.invalidate?.();
		}
		children.length = 0;
		for (const child of ordered) {
			children.push(child);
			maybeGroupToolComponent(parent, child);
		}
	}
}

function maybeGroupToolComponent(parent: any, component: any): void {
	if (!toolGroupingEnabled() || !isGroupableTool(component) || isToolGroupComponent(parent)) return;
	const children = parent?.children;
	if (!Array.isArray(children)) return;
	const index = children.indexOf(component);
	if (index <= 0) return;
	const previousEntry = findPreviousToolSibling(children, index - 1);
	if (!previousEntry) return;
	const previous = previousEntry.child;
	if (isToolGroupComponent(previous)) {
		children.splice(index, 1);
		previous.addTool(component);
		return;
	}
	if (isGroupableTool(previous)) {
		children[previousEntry.index] = groupTools(parent, [previous, component], (previous as any).expanded === true || (component as any).expanded === true);
		children.splice(index, 1);
	}
}

export function attachTree(root: any): void {
	for (const node of mountedContainers(root)) {
		const children = node.children;
		if (!children.length) continue;
		addSequence.delete(node);
		const ordered = children.some(isToolGroupComponent) ? releaseGroups(node) : children.slice();
		let latest = true;
		for (let i = ordered.length - 1; i >= 0; i--) {
			const child = ordered[i];
			if (isAssistantMessageComponent(child)) {
				child[SUPERSEDED_KEY] = !latest;
				latest = false;
			}
		}
		children.length = 0;
		let added = 0;
		try {
			for (const child of ordered) {
				children.push(child);
				added++;
				if (child instanceof Container && Object.isExtensible(child)) trackChild(node, child);
				if (child instanceof ToolExecutionComponent) (child as any).updateDisplay();
				maybeGroupToolComponent(node, child);
			}
		} finally {
			// On a Pi whose rows are not as expected, the rest of the transcript stays.
			children.push(...ordered.slice(added));
		}
	}
}

export function bindContainer(on: BindMethod): void {
	on("addChild", original => function (component) {
		const result = original.call(this, component);
		if (!(component instanceof Container) || !Object.isExtensible(component)) return result;
		const config = viewConfig(this) ?? viewConfig(component);
		inView(config, () => {
			trackChild(this, component);
			if (component.constructor === Container) attachTree(component);
			maybeGroupToolComponent(this, component);
			if (isAssistantMessageComponent(component)) {
				(component as any)[SUPERSEDED_KEY] = false;
				supersedeEarlierAssistantMessages(this, component);
			}
		});
		return result;
	}, (parent, child) => viewConfig(parent) ?? (child instanceof ToolExecutionComponent ? viewConfig(child) : undefined));
	on("removeChild", original => function (component) {
		const result = original.call(this, component);
		if (component?.[COMPONENT_PARENT] === this) delete component[COMPONENT_PARENT];
		return result;
	});
	on("clear", original => function () {
		for (const child of this.children) {
			if (child?.[COMPONENT_PARENT] === this) delete child[COMPONENT_PARENT];
		}
		return original.call(this);
	});
}

const drawnWidths = new WeakMap<object, number>();

/**
 * Pi draws the old transcript once more after a session has ended, and shows it until the extensions are loaded again.
 * Call this before the plugin lets go of the view, and the result after it: the transcript then stays as it was.
 * Nothing filters what is written to the terminal by then, so the copy marks go here.
 */
export function holdTranscript(root: object): () => void {
	const held: Array<{ node: any; width: number; lines: string[]; below: number }> = [];
	for (const node of mountedContainers(root)) {
		const width = drawnWidths.get(node), { children } = node;
		if (width === undefined || !Object.isExtensible(node) || !children.some(isTranscriptEntry)) continue;
		// What Pi and other extensions tell comes below the last message, and Pi writes it over what it told before.
		const notices = children.slice(children.findLastIndex(isContainer) + 1);
		const drawn = node.render(width).map(stripMarks);
		const lines = drawn.slice(0, drawn.length - drawAll(notices, width).length);
		// Checked only now: drawing removes a `render` held for an earlier session. Any other is not ours.
		if (!Object.hasOwn(node, "render")) held.push({ node, width, lines, below: notices.length });
	}
	return () => {
		for (const { node, width, lines, below } of held) {
			const { children } = node, { length } = children;
			const render = (room: number): string[] => {
				if (room === width && node.children === children && children.length >= length && !viewConfig(node)) {
					const notices = children.slice(length - below);
					if (!notices.some(isContainer)) return [...lines, ...drawAll(notices, room)];
				}
				if (node.render === render) delete node.render;
				return Object.getPrototypeOf(node).render.call(node, room);
			};
			node.render = render;
		}
	};
}

const isContainer = (child: any): boolean => child instanceof Container;
const drawAll = (children: any[], width: number): string[] => children.flatMap(child => child.render(width));
const isTranscriptEntry = (child: any): boolean => isToolGroupComponent(child) || isAssistantMessageComponent(child)
	|| [ToolExecutionComponent, UserMessageComponent, CustomMessageComponent].some(type => child instanceof type);

/** The lines of a tool row of ours, in the mode that the settings ask for. `draw`: as Pi draws it. */
function renderRow(row: any, width: number, draw: () => string[]): string[] {
	const cached = row[TOOL_RENDER_CACHE];
	if (cached?.width === width && cached.mode === rowMode(row) && cached.epoch === palette().epoch) {
		// Pi records where the mouse finds what while it draws.
		if (cached.mouseLayout) row.mouseLayout = cached.mouseLayout;
		return cached.lines;
	}
	const exact = hasExactLines(row, width);
	const restore = transparentShell(row, exact);
	let drawn: string[];
	try {
		drawn = draw();
	} finally {
		restore?.();
	}
	// Taken now: drawing may have changed the colors.
	const mode = rowMode(row), { epoch } = palette();
	const lines = mode === "default" ? drawn.map(keepPanel) : withoutPanel(row, drawn, width, exact, mode);
	if (lines.length > 0) row[TOOL_RENDER_CACHE] = { width, mode, epoch, lines, mouseLayout: row.mouseLayout };
	return lines;
}

function withoutPanel(row: any, drawn: string[], width: number, exact: boolean, mode: ReturnType<typeof rowMode>): string[] {
	const content = trimRenderedBlankLines(drawn);
	// An image takes exactly the rows it was drawn with, so none may be removed or added.
	if (content.length === 0 || ((!exact || row.imageComponents?.length) && content.some(isTerminalImageLine))) return drawn;
	const lines = content.map((line) => {
		const normalized = normalizeLeadingCheckGlyph(line);
		if (exact) return normalized;
		const bare = stripOuterBackgroundAnsi(normalized);
		// Pi fills up its lines: where they are too wide, the spaces must not count as text that was cut off.
		return clampLineWidth(width > withinTerminal(width) ? trimAnsiRight(bare) : bare, width);
	});
	return framed(lines, width, mode);
}

export function bindContainerRender(on: BindMethod): void {
	on("render", originalRender => scopedView(function (this: any, width: number): string[] {
		if (isOwnRow(this)) return renderRow(this, width, () => originalRender.call(this, width));
		if (drawnWidths.get(this) !== width) drawnWidths.set(this, width);
		const projected = projectedThoughts(this);
		if (!projected) return formatTodoOverlayLines(originalRender.call(this, width), width);
		const { children } = this;
		try {
			this.children = projected;
			return formatTodoOverlayLines(originalRender.call(this, width), width);
		} finally {
			this.children = children;
		}
	}));
}
