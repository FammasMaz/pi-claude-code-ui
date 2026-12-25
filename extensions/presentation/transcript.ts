import { AssistantMessageComponent, CustomMessageComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";

import type { BindMethod } from "../host/view-method";
import { formatTodoOverlayLines } from "./agents";
import { clampLineWidth, isBlankLine, normalizeLeadingCheckGlyph, splitRenderedImageBlock, stripCopyMarks, stripOuterBackgroundAnsi, terminalColumnCeiling, TRANSPARENT_BG } from "./ansi";
import {
	activeView, isAssistantMessageComponent, isOwnRow, isSpacerComponent, isToolGroupComponent, mountedContainers,
	TOOL_RENDER_CACHE,
} from "./components";
import { isGroupableTool, ToolGroupComponent } from "./groups";
import { palette, toolBranchRenderCacheKey } from "./palette";
import { borderLine, ToolText } from "./text";
import { hidesSupersededThinking, messageHasThinkingContent, projectedThoughts, SUPERSEDED_KEY } from "./thinking";
import { COMPONENT_PARENT, viewConfig } from "../session/config";
import { backgroundMode, getThinkingMode, inView, scopedView, toolGroupingEnabled } from "../session/scope";

const transparentPanel = (text: string) => TRANSPARENT_BG + text + TRANSPARENT_BG;

/** Whether every line of the row's box is as wide as asked, so that nobody has to measure thousands of them. */
const hasExactLines = (row: any, width: number): boolean =>
	width > 2 * (row.contentBox?.paddingX ?? 1) && width <= (terminalColumnCeiling() || width)
	&& !!row.contentBox?.children?.every((child: any) => (child.child ?? child) instanceof ToolText);

function transparentShell(row: any, exact: boolean) {
	if (backgroundMode() === "default") return;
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
	if (value instanceof AssistantMessageComponent || (value as any)?.constructor?.name === "AssistantMessageComponent") {
		if (hidesSupersededThinking(value, (value as any).lastMessage) && !(value as any).lastMessage.content.some((block: any) => block.type === "text" && block.text.trim())) return true;
		// Empty assistant framing stays ignorable so it never splits tool groups.
		// A rendered thinking row ("Thought for Xs" / live thinking) is a visible
		// boundary: tool calls that follow it must start a new group instead of
		// silently joining the batch that ran before the thought.
		const contentChildren = (value as any).contentContainer?.children;
		if (!Array.isArray(contentChildren) || contentChildren.length === 0) return true;
		return contentChildren.every((child: any) => isSpacerComponent(child));
	}
	return false;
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
		group = new ToolGroupComponent();
		group.addTool(previous);
		group[COMPONENT_PARENT] = parent;
		children[previousEntry.index] = group;
	}
	group.expanded = group.expanded === true || incoming.some((tool) => tool?.expanded === true);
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
		const group = new ToolGroupComponent();
		group.expanded = (previous as any).expanded === true || (component as any).expanded === true;
		group.addTool(previous);
		group.addTool(component);
		(group as any)[COMPONENT_PARENT] = parent;
		children[previousEntry.index] = group;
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
		for (const child of ordered) {
			children.push(child);
			if (child instanceof Container && Object.isExtensible(child)) trackChild(node, child);
			if (child instanceof ToolExecutionComponent) (child as any).updateDisplay();
			maybeGroupToolComponent(node, child);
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
		const drawn = node.render(width).map(stripCopyMarks);
		const lines = drawn.slice(0, drawn.length - drawAll(notices, width).length);
		// Checked last: drawing ends what is left of the session before.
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

export function bindContainerRender(on: BindMethod): void {
	on("render", originalRender => scopedView(function (this: any, width: number): string[] {
		if (!isOwnRow(this)) {
			if (drawnWidths.get(this) !== width) drawnWidths.set(this, width);
		} else {
			const cached = (this as any)[TOOL_RENDER_CACHE];
			const branchKey = toolBranchRenderCacheKey();
			if (
				cached?.width === width
				&& cached?.mode === backgroundMode()
				&& cached?.branchKey === branchKey
				&& cached?.branchEpoch === palette().epoch
			) {
				// A cache hit skips Container.render, which is also where fullscreen
				// mouse targets are recorded. Restore the layout from that render.
				if (cached.mouseLayout) (this as any).mouseLayout = cached.mouseLayout;
				return cached.lines;
			}
		}

		const source = this.children;
		const projected = projectedThoughts(this);
		const exact = isOwnRow(this) && hasExactLines(this, width);
		const restore = isOwnRow(this) ? transparentShell(this, exact) : undefined;
		let rendered: string[];
		try {
			if (projected) this.children = projected;
			rendered = originalRender.call(this, width);
		} finally {
			if (projected) this.children = source;
			restore?.();
		}
		const mouseLayout = (this as any).mouseLayout;
		if (!Array.isArray(rendered) || rendered.length === 0) return rendered;
		const todoOverlay = formatTodoOverlayLines(rendered, width);
		if (!isOwnRow(this)) return todoOverlay;
		const branchCache = { branchKey: toolBranchRenderCacheKey(), branchEpoch: palette().epoch };
		if (backgroundMode() === "default") {
			(this as any)[TOOL_RENDER_CACHE] = { width, mode: backgroundMode(), lines: rendered, mouseLayout, ...branchCache };
			return rendered;
		}

		let start = 0;
		while (start < rendered.length && isBlankLine(rendered[start])) start++;
		let end = rendered.length - 1;
		while (end >= start && isBlankLine(rendered[end])) end--;
		if (start > end) return rendered;

		const content = rendered.slice(start, end + 1);
		const { textLines, imageLines } = exact && !(this as any).imageComponents?.length ? { textLines: content, imageLines: [] } : splitRenderedImageBlock(content);
		if (imageLines.length > 0) {
			(this as any)[TOOL_RENDER_CACHE] = { width, mode: backgroundMode(), lines: rendered, mouseLayout, ...branchCache };
			return rendered;
		}
		// Agent-family tools stay column-aligned with every other tool row — no extra
		// leading indent (the old nested pad made Agent look offset from Read/Bash).
		const core = textLines.map((line) => {
			const normalized = normalizeLeadingCheckGlyph(line);
			return exact ? normalized : clampLineWidth(stripOuterBackgroundAnsi(normalized), width);
		});
		const spacerLine = " ".repeat(width);
		let result: string[];

		if (backgroundMode() === "outlines") {
			const ruleWidth = Math.max(1, width);
			const framed = core.length > 0 ? [borderLine(ruleWidth), ...core, borderLine(ruleWidth)] : [];
			result = [spacerLine, ...framed, ...imageLines];
		} else {
			result = [spacerLine, ...core, ...imageLines];
		}

		(this as any)[TOOL_RENDER_CACHE] = { width, mode: backgroundMode(), lines: result, mouseLayout, ...branchCache };
		return result;
	}));
}
