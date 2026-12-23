import * as PiTui from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

import type { MessageRenderers } from "../host/message-render";
import type { BindMethod, BindToolMethod } from "../host/view-method";
import { brightenRenderedLine, COPY_DROP_LINE, COPY_MARK_PREFIX, removeCopySkipped, stripAnsi } from "./ansi";
import { clearToolRenderCache, hidesImages, IMAGES_REMOVED, requestComponentRender } from "./components";
import { openClickedDiff } from "./diff-window";
import { ThinkingParagraph } from "./markdown";
import { assistantViews, clearMessageRenderCache, THINKING_HOVER_KEY } from "./messages";
import { HiddenThinkingSummary } from "./thinking";
import { COMPONENT_PARENT, viewConfig } from "../session/config";
import { mouse, mouseState, ownsMouse, releaseHeldView } from "../session/mouse";
import { scopedView } from "../session/scope";

export type MouseLayoutEntry = { component?: any; height: number; top: number };

/**
 * A single left click. The second click of a double-click is left to pi (word selection):
 * pi reports it as another click, and toggling on it undid the first one.
 */
export function isPrimaryClick(event: TuiMouseEvent): boolean {
	return event.type === "click" && event.button === "left" && (event.clickCount ?? 1) === 1;
}

/**
 * The fullscreen transcript follows its end: while you are at the bottom, anything that grows
 * keeps the bottom pinned, so a row expanded by a click slid up and away from the mouse (and
 * the next click hit whatever moved under it). Before expanding, stop following, so the row
 * stays put and the new lines open below it. Once the new height is laid out (patched
 * ScrollView.updateLayout below), scroll down just enough to show them, never past the row's
 * header. Collapsing needs nothing: the position is kept, and the transcript follows its end
 * again once it is back at the bottom.
 */

/** Screen rect of a scroll view in the TUI's last layout. */
function scrollViewRect(tui: any, view: any): { y: number; height: number } | undefined {
	const visit = (box: any): any => {
		if (!box) return undefined;
		if (box.scrollView === view) return box.rect;
		for (const child of box.children ?? []) {
			const found = visit(child);
			if (found) return found;
		}
		return undefined;
	};
	return visit(tui?.currentLayout?.root);
}

function keepClickedRowInPlace(ui: any, expanding: boolean, component?: any, event?: TuiMouseEvent): void {
	if (!expanding) return;
	if (mouse.dispatch) mouse.dispatch.opened = true;
	try {
		const tui = mouse.dispatch?.tui ?? ui;
		const view = tui?.getPrimaryScrollView?.();
		if (!view || typeof view.scrollTo !== "function") return;
		if (view.isFollowingEnd === true) view.scrollTo(view.scrollTop, { disableFollow: true });
		const screenY = (event as any)?.screenY;
		const rect = scrollViewRect(tui, view);
		const state = mouseState(tui);
		if (state.reveal && mouse.reveals.get(state.reveal.view) === state) mouse.reveals.delete(state.reveal.view);
		state.reveal = {
			view,
			top: component && event && typeof screenY === "number" && rect ? view.scrollTop + (screenY - event.y - rect.y) : undefined,
			component,
			width: event?.width ?? 0,
			until: Date.now() + 1000,
		};
		mouse.reveals.set(view, state);
	} catch { /* regular (non-fullscreen) mode has no scroll view */ }
}

/**
 * Scroll position that shows a just-expanded row: unchanged if it fits below, otherwise down
 * just enough to show its end, but never past its header.
 */
export function revealScrollTop(rowTop: number, rowHeight: number, scrollTop: number, viewportHeight: number): number {
	if (rowHeight <= 0 || viewportHeight <= 0) return scrollTop;
	const overflow = rowTop + rowHeight - (scrollTop + viewportHeight);
	if (overflow <= 0) return scrollTop;
	return Math.max(scrollTop, Math.min(scrollTop + overflow, rowTop));
}

export function bindScrollReveal(on: BindMethod): void {
	on("updateLayout", original => function (...args: any[]) {
		const result = original.apply(this, args);
		const state = mouse.reveals.get(this);
		if (!state?.reveal) return result;
		const reveal = state.reveal;
		state.reveal = undefined;
		mouse.reveals.delete(this);
		if (Date.now() > reveal.until) return result;
		try {
			const viewport = this.viewportHeight;
			if (reveal.top !== undefined && reveal.component && reveal.width > 0) {
				const height = reveal.component.render(reveal.width)?.length ?? 0;
				const target = revealScrollTop(reveal.top, height, this.scrollTop, viewport);
				if (target !== this.scrollTop) this.scrollTo(target);
			}
			// Still at the bottom (the row fit, or did not grow): keep following the end, so
			// new output keeps scrolling in and no "jump to latest" prompt appears.
			const maxScrollTop = Math.max(0, (this.contentHeight ?? 0) - viewport);
			if (this.scrollTop >= maxScrollTop && this.isFollowingEnd !== true) this.scrollTo(maxScrollTop);
		} catch { /* layout changed under us */ }
		return result;
	}, view => viewConfig(mouse.reveals.get(view)?.ui?.deref()));
}

function toggleExpandedComponent(component: any, event?: TuiMouseEvent): boolean {
	if (!component || typeof component.setExpanded !== "function") return false;
	const expanding = component.expanded !== true;
	keepClickedRowInPlace(component.ui, expanding, component, event);
	component.setExpanded(expanding);
	return true;
}

export const GROUP_HOVER_KEY = Symbol.for("pi-claude-style-tools:group-hover");

export function setGroupHover(group: any, rowStart: number): boolean {
	if (group[GROUP_HOVER_KEY] === rowStart) return false;
	group[GROUP_HOVER_KEY] = rowStart;
	return true;
}

export function mouseLayoutTarget(
	layout: { width: number; children: MouseLayoutEntry[] } | undefined,
	event: TuiMouseEvent,
): MouseLayoutEntry | undefined {
	if (!layout || layout.width !== event.width || event.y < 0 || event.y >= event.height) return undefined;
	return layout.children.find((entry) => event.y >= entry.top && event.y < entry.top + entry.height);
}

export function toggleGroupedTools(group: any, tools: any[], event?: TuiMouseEvent): { handled: true } | undefined {
	const targets = tools.filter((tool) => typeof tool?.setExpanded === "function");
	if (targets.length === 0) return undefined;
	// Shown open (any call expanded) → close all; shown closed → open all.
	const expanded = !targets.some((tool) => tool.expanded === true);
	keepClickedRowInPlace(targets.find((tool) => tool?.ui)?.ui, expanded, group, event);
	for (const tool of targets) tool.setExpanded(expanded);
	if (Array.isArray(group?.tools)) group.expanded = group.tools.some((tool: any) => tool?.expanded === true);
	group.invalidate?.();
	const ui = targets.find((tool) => typeof tool?.ui?.requestRender === "function")?.ui;
	ui?.requestRender?.();
	return { handled: true };
}

// pi counts a click only when the press and the release land on the same cell, so a pointer
// that drifts across a cell edge while clicking (a trackpad press often does) selected a
// character instead of expanding the row. Within one cell of the press, moves are dropped and
// the release is reported where the press was. Farther moves are drags, as before.
const CLICK_SLOP_CELLS = 1;

// While the transcript follows its end, new output scrolls it, and pi compares a press and its
// release by their place in the transcript: a line arriving mid-click turned the click into a
// selection. Hold the view still while the left button is down, then follow again, unless the
// click opened a row (which keeps it in place) or something else scrolled the view meanwhile
// (a scrollbar drag, the wheel).

type RawMouseEvent = { button: number; x: number; y: number; release?: boolean };

/** pi's raw mouse handling with the click fixes around it: slop, and a held view while pressed. */
export function dispatchMouseWithClickFixes(tui: any, input: RawMouseEvent, original: (raw: RawMouseEvent) => unknown): unknown {
	const state = mouseState(tui);
	const raw = applyClickSlop(input, state);
	if (!raw) return undefined;
	const leftButton = (raw.button & 64) === 0 && (raw.button & 3) === 0;
	const leftPress = leftButton && (raw.button & 32) === 0 && !raw.release;
	const leftRelease = leftButton && raw.release === true;
	if (leftPress) holdViewForPress(tui, raw.x, raw.y);
	else if (leftButton && (raw.button & 32) !== 0) armHeldViewTimer(tui); // still dragging
	const previous = mouse.dispatch;
	const dispatch = mouse.dispatch = { tui, opened: false, claimed: false };
	try {
		return original(raw);
	} finally {
		mouse.dispatch = previous;
		if (leftRelease) releaseHeldView(state, !dispatch.opened, tui);
		if ((input.button & 35) === 35 && !dispatch.claimed) clearHover(tui);
	}
}

function holdViewForPress(tui: any, x: number, y: number): void {
	releaseHeldView(mouseState(tui), true, tui);
	try {
		const view = tui?.getPrimaryScrollView?.();
		if (!view || view.isFollowingEnd !== true || typeof view.scrollTo !== "function") return;
		// Only presses in the transcript need the hold. A click in the editor (to move the
		// cursor) must not stop the transcript from following its end, which also showed
		// pi's "Jump to latest message" indicator while the button was down.
		if (!pressInsideScrollView(tui, view, x, y)) return;
		view.scrollTo(view.scrollTop, { disableFollow: true });
		mouseState(tui).held = { view, top: view.scrollTop };
		mouse.holds.add(view);
		// A release can go missing (the pointer left the window); never stay held.
		armHeldViewTimer(tui);
	} catch { /* no scroll view in regular mode */ }
}

function armHeldViewTimer(tui: any): void {
	const state = mouseState(tui);
	const heldView = state.held;
	if (!heldView) return;
	if (heldView.timer) clearTimeout(heldView.timer);
	heldView.timer = setTimeout(() => {
		if (mouse.screens.get(tui.terminal ?? tui) !== state || (state.owner && !ownsMouse(tui))) return;
		releaseHeldView(state, true, tui);
	}, 8000);
	unrefTimer(heldView.timer);
}

/**
 * Whether pi's "Jump to latest message" indicator must stay hidden: a press holds the view
 * still at its end. The hold suppresses following (so pi reports "not following") although
 * the viewport still sits on the newest line; once held output moves the view off the end,
 * the indicator is true again and shows.
 */
export function pressHoldsViewAtEnd(view: any): boolean {
	if (!mouse.holds.has(view)) return false;
	const maxTop = Math.max(0, (Number(view.contentHeight) || 0) - (Number(view.viewportHeight) || 0));
	return Number(view.scrollTop) >= maxTop;
}

/** Whether a screen cell lies inside the scroll view's box of the current fullscreen layout. */
export function pressInsideScrollView(tui: any, view: any, x: number, y: number): boolean {
	const root = tui?.currentLayout?.root;
	if (!root) return true; // no layout to check against: keep the old behaviour
	const find = (box: any): any => {
		if (box?.scrollView === view) return box;
		for (const child of box?.children ?? []) {
			const match = find(child);
			if (match) return match;
		}
		return undefined;
	};
	const box = find(root);
	if (!box?.rect) return true;
	const r = box.rect;
	return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

/** The mouse event pi should see, or undefined to drop it (a tiny move while pressed). */
export function applyClickSlop<T extends { button: number; x: number; y: number; release?: boolean }>(raw: T, state: ReturnType<typeof mouseState>): T | undefined {
	const button = raw.button;
	const wheel = (button & 64) !== 0;
	const motion = (button & 32) !== 0;
	const left = !wheel && (button & 3) === 0;
	if (!left) return raw;
	if (!motion && !raw.release) {
		state.press = { x: raw.x, y: raw.y, dragging: false };
		return raw;
	}
	const press = state.press;
	if (!press) return raw;
	if (raw.release) state.press = undefined;
	if (press.dragging) return raw;
	const near = Math.abs(raw.x - press.x) <= CLICK_SLOP_CELLS && Math.abs(raw.y - press.y) <= CLICK_SLOP_CELLS;
	if (!near) {
		press.dragging = true;
		return raw;
	}
	if (motion) return undefined;
	return raw.x === press.x && raw.y === press.y ? raw : { ...raw, x: press.x, y: press.y };
}

export function claimClickHover(owner: object, clear: (silent?: boolean) => void): void {
	const dispatch = mouse.dispatch;
	const ui = dispatch?.tui ?? viewConfig(owner)?.view?.deref();
	if (!ui) return;
	if (dispatch) dispatch.claimed = true;
	const state = mouseState(ui);
	if (state.hover?.owner === owner) return;
	const previous = state.hover;
	state.hover = { owner, clear };
	previous?.clear();
}

function clearHover(tui: any): void {
	const state = mouseState(tui);
	const previous = state.hover;
	if (!previous) return;
	state.hover = undefined;
	previous.clear();
	tui.requestRender();
}

export function bindFullscreen(on: BindMethod): void {
	on("handleMouseEvent", original => function (input: RawMouseEvent) {
		if (!ownsMouse(this)) return original.call(this, input);
		return dispatchMouseWithClickFixes(this, input, raw => original.call(this, raw));
	});
	on("handleViewportInput", original => function (data: string) {
		if (data === "\x1b[O" && ownsMouse(this)) clearHover(this);
		return original.call(this, data);
	});
	on("compositeScrollToEndIndicator", original => function (screen: string[], layout: any, width: number) {
		const view = layout?.primaryScrollView ?? this.implicitScrollView;
		if (ownsMouse(this) && pressHoldsViewAtEnd(view)) {
			this.scrollToEndIndicatorRect = undefined;
			return screen;
		}
		return original.call(this, screen, layout, width);
	});
}

interface SelectedRow {
	line: string;
	start: number;
	end: number;
}

/** Selection text rebuilt from the rows Pi selected, minus COPY_SKIP spans and COPY_DROP rows. */
function selectionTextWithoutChrome(rows: SelectedRow[]): string | undefined {
	const slice = (PiTui as any).sliceByColumn;
	const strip = (PiTui as any).stripTerminalSequences;
	if (typeof slice !== "function" || typeof strip !== "function") return undefined;
	const lines: string[] = [];
	for (const { line, start, end } of rows) {
		if (line.includes(COPY_DROP_LINE)) continue;
		const selected = slice(line, start, Math.max(0, end - start), true);
		lines.push(strip(removeCopySkipped(selected)).trimEnd());
	}
	return lines.join("\n");
}

// Fullscreen owns mouse selection and builds the copied text from rendered rows, so
// box borders and gutters would land on the clipboard. Pi asks getSelectionColumns for
// each selected row in order; record those rows while Pi builds its text, then rebuild it
// without the marked decoration. Rows without markers come out exactly as Pi made them.
export function bindFullscreenCopy(on: BindMethod): void {
	on("getActiveSelectionText", originalText => function () {
		if (typeof this.getSelectionColumns !== "function" || !ownsMouse(this)) return originalText.call(this);
		const rows: SelectedRow[] = [];
		const ownColumns = Object.prototype.hasOwnProperty.call(this, "getSelectionColumns");
		const columnsOf = this.getSelectionColumns;
		this.getSelectionColumns = function recordSelectedRow(this: any, line: unknown, ...rest: unknown[]) {
			const columns = columnsOf.call(this, line, ...rest);
			rows.push({ line: typeof line === "string" ? line : "", start: columns?.start ?? 0, end: columns?.end ?? 0 });
			return columns;
		};
		let text: string | undefined;
		try {
			text = originalText.call(this);
		} finally {
			if (ownColumns) this.getSelectionColumns = columnsOf;
			else delete this.getSelectionColumns;
		}
		if (typeof text !== "string" || !rows.some((row) => row.line.includes(COPY_MARK_PREFIX))) return text;
		// Only rebuild when the recorded rows are the ones Pi joined; otherwise keep Pi's text.
		if (rows.length !== text.split("\n").length) return text;
		const cleaned = selectionTextWithoutChrome(rows);
		// A selection of nothing but decoration copies what is on screen.
		return cleaned && cleaned.trim() ? cleaned : text;
	});
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | null | undefined): void {
	(timer as any)?.unref?.();
}

function thinkingVisualChild(child: any): any {
	const inner = child?.child ?? child;
	if (
		inner instanceof HiddenThinkingSummary
		|| inner instanceof ThinkingParagraph
		|| inner?.constructor?.name === "HiddenThinkingSummary"
		|| inner?.constructor?.name === "ThinkingParagraph"
	) return inner;
	return undefined;
}

function thinkingLayout(component: any, width: number): Array<{ component: any; height: number }> {
	const container = component?.contentContainer;
	const children = assistantViews.get(container?.children)?.children ?? [];
	return children.map((child: any) => ({ component: child, height: child.render(width).length }));
}

function thinkingRowAt(component: any, event: TuiMouseEvent): any {
	let childY = 0;
	for (const entry of thinkingLayout(component, event.width)) {
		if (event.y >= childY && event.y < childY + entry.height) return thinkingVisualChild(entry.component);
		childY += entry.height;
	}
	return undefined;
}

function setThinkingHover(component: any, hovered: any): boolean {
	const previous = component[THINKING_HOVER_KEY];
	if (previous === hovered) return false;
	previous?.setHovered?.(false);
	if (hovered) hovered.setHovered(true);
	component[THINKING_HOVER_KEY] = hovered;
	clearMessageRenderCache(assistantViews.get(component.contentContainer?.children));
	return true;
}

export const assistantMouse: MessageRenderers["mouse"] = scopedView(function (originalHandleMouse: Function, event: TuiMouseEvent) {
	const hovered = thinkingRowAt(this, event);
	if (event.type === "move" && hovered) {
		claimClickHover(this, silent => { if (setThinkingHover(this, undefined) && !silent) requestComponentRender(this); });
	}
	const hoverChanged = event.type === "move" ? setThinkingHover(this, hovered) : false;
	if (event.type === "move") return hoverChanged ? { handled: true, render: true } : undefined;
	// Claim the row before Pi's MouseRegion. Its handler restores the italic
	// "Thinking…" label while a block is streaming.
	if (isPrimaryClick(event) && hovered && this.lastMessage) {
		const overrides = this.thinkingVisibilityOverrides instanceof Map
			? this.thinkingVisibilityOverrides
			: new Map();
		this.thinkingVisibilityOverrides = overrides;
		const hide = hovered instanceof ThinkingParagraph && !hovered.folded;
		keepClickedRowInPlace(undefined, !hide, this, event);
		overrides.set(hovered.run, hide);
		this.updateContent(this.lastMessage);
		return { handled: true };
	}
	return typeof originalHandleMouse === "function" ? originalHandleMouse.call(this, event) : undefined;
});

const TOOL_HOVER_KEY = Symbol.for("pi-claude-style-tools:tool-hover");

export function setToolHover(component: any, hovered: boolean): boolean {
	if (component[TOOL_HOVER_KEY] === hovered) return false;
	component[TOOL_HOVER_KEY] = hovered;
	clearToolRenderCache(component);
	return true;
}

// Pi's result MouseRegion calls setExpanded during synchronous dispatch. Route
// just that call through the row toggle, without replacing a long-lived region.
export const rowClicks = new WeakMap<object, TuiMouseEvent>();

export function bindToolMouse(on: BindToolMethod): void {
	on("render", originalRender => scopedView(function (this: any, width: number) {
		// Out of its group again: a row on its own may show its images.
		if (this[IMAGES_REMOVED] && !hidesImages(this)) this.updateDisplay();
		const lines = originalRender.call(this, width);
		if (this[TOOL_HOVER_KEY] !== true || !Array.isArray(lines)) return lines;
		const titleIndex = lines.findIndex((line: string) => stripAnsi(line).trim().length > 0 && !/^\s*[╭╰─│]+\s*$/.test(stripAnsi(line)));
		if (titleIndex < 0) return lines;
		const rendered = lines.slice();
		rendered[titleIndex] = brightenRenderedLine(rendered[titleIndex]);
		return rendered;
	}));
	on("handleMouse", originalHandleMouse => function (event: TuiMouseEvent) {
		if (event.type === "move") {
			claimClickHover(this, silent => { if (setToolHover(this, false) && !silent) requestComponentRender(this); });
			return setToolHover(this, true) ? { handled: true, render: true } : undefined;
		}
		if (event.type !== "click" || event.button !== "left" || !this.result) return originalHandleMouse.call(this, event);
		if (!isPrimaryClick(event)) return;
		rowClicks.set(this, event);
		try {
			const result = originalHandleMouse.call(this, event);
			if (result) return result;
		} finally {
			rowClicks.delete(this);
		}
		return toggleToolRowByClick(this, event);
	}, original => function (event: TuiMouseEvent) {
		return isPrimaryClick(event) && openClickedDiff(this, event) ? { handled: true } : original.call(this, event);
	});
}

export function toggleToolRowByClick(tool: any, event: TuiMouseEvent): { handled: true } | undefined {
	const group = tool[COMPONENT_PARENT];
	if (group?.constructor?.name === "ToolGroupComponent") return toggleGroupedTools(group, Array.isArray(group.tools) ? group.tools : [tool], event);
	if (!toggleExpandedComponent(tool, event)) return undefined;
	requestComponentRender(tool);
	return { handled: true };
}
