import * as PiTui from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

import type { MessageRenderers } from "../host/message-render";
import type { BindMethod, BindToolMethod } from "../host/view-method";
import { brightenRenderedLine, COPY_DROP_LINE, MARK_PREFIX, removeCopySkipped, stripAnsi } from "./ansi";
import { clearToolRenderCache, isToolGroupComponent, requestComponentRender, staysClosed } from "./components";
import { openClickedDiff } from "./diff-window";
import { ThinkingParagraph } from "./markdown";
import { assistantViews, clearMessageRenderCache, THINKING_HOVER_KEY, thinkingRuns } from "./messages";
import { HiddenThinkingSummary, isLiveFoldableThinking } from "./thinking";
import { COMPONENT_PARENT, viewConfig } from "../session/config";
import { mouse, mouseState, ownsMouse, releaseHeldView } from "../session/mouse";
import { scopedView } from "../session/scope";

/** A click with the left button, but not the second one of a double click, which selects a word. */
export function isPrimaryClick(event: TuiMouseEvent): boolean {
	return event.type === "click" && event.button === "left" && (event.clickCount ?? 1) === 1;
}

/** Where a scroll view is on the screen, by the TUI's last layout. */
function scrollViewRect(tui: any, view: any): { x: number; y: number; width: number; height: number } | undefined {
	const find = (box: any): any => {
		if (box?.scrollView === view) return box.rect;
		for (const child of box?.children ?? []) {
			const rect = find(child);
			if (rect) return rect;
		}
		return undefined;
	};
	return find(tui?.currentLayout?.root);
}

/**
 * A fullscreen transcript follows its end, so a row at the end that opens would move up, away from the mouse. It stops
 * following before that, and once Pi has laid out the row anew (bindScrollReveal) scrolls down as far as needed to show it.
 * Closing a row needs nothing.
 */
export function keepClickedRowInPlace(ui: any, expanding: boolean, component: any, event: TuiMouseEvent): void {
	if (!expanding) return;
	if (mouse.dispatch) mouse.dispatch.opened = true;
	try {
		const tui = mouse.dispatch?.tui ?? ui;
		const view = tui?.getPrimaryScrollView?.();
		if (!view || typeof view.scrollTo !== "function") return;
		if (view.isFollowingEnd === true) view.scrollTo(view.scrollTop, { disableFollow: true });
		const rect = scrollViewRect(tui, view);
		const state = mouseState(tui);
		if (state.reveal && mouse.reveals.get(state.reveal.view) === state) mouse.reveals.delete(state.reveal.view);
		state.reveal = {
			view,
			top: rect && view.scrollTop + (event.screenY - event.y - rect.y),
			component,
			width: event.width,
			until: Date.now() + 1000,
		};
		mouse.reveals.set(view, state);
	} catch { /* regular (non-fullscreen) mode has no scroll view */ }
}

/** Where to scroll to for a row that just opened: no further than its end needs, and never past its start. */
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
			if (reveal.top !== undefined) {
				const height = reveal.component.render(reveal.width).length;
				const target = revealScrollTop(reveal.top, height, this.scrollTop, viewport);
				if (target !== this.scrollTop) this.scrollTo(target);
			}
			// Still at the end: follow it as before.
			const maxScrollTop = Math.max(0, (this.contentHeight ?? 0) - viewport);
			if (this.scrollTop >= maxScrollTop && this.isFollowingEnd !== true) this.scrollTo(maxScrollTop);
		} catch { /* layout changed under us */ }
		return result;
	}, view => viewConfig(mouse.reveals.get(view)?.ui?.deref()));
}

/**
 * To Pi a click is a press and a release at the same place, and all else selects text. But a pointer may move a little
 * between them, as it often does on a trackpad: this far from the press it did not move at all.
 */
const CLICK_SLOP_CELLS = 1;

type RawMouseEvent = { button: number; x: number; y: number; release?: boolean };
/** The numbers are those of the terminal: which button in the lowest two bits, 32 for a move and 64 for the wheel. */
const isLeftButton = ({ button }: RawMouseEvent): boolean => (button & (64 | 3)) === 0;
const isMotion = ({ button }: RawMouseEvent): boolean => (button & 32) !== 0;
/** A move without any button. */
const isHover = ({ button }: RawMouseEvent): boolean => (button & (32 | 3)) === (32 | 3);

/**
 * Pi's handling of the mouse, with two things that keep clicks from becoming selections: CLICK_SLOP_CELLS, and that the
 * transcript stands still while the left button is down. It follows its end again after that, unless the click opened a
 * row or something else scrolled it.
 */
export function dispatchMouseWithClickFixes(tui: any, input: RawMouseEvent, original: (raw: RawMouseEvent) => unknown): unknown {
	const state = mouseState(tui);
	const raw = applyClickSlop(input, state);
	if (!raw) return undefined;
	const left = isLeftButton(raw);
	if (left && isMotion(raw)) armHeldViewTimer(tui);
	else if (left && !raw.release) holdViewForPress(tui, raw.x, raw.y);
	const previous = mouse.dispatch;
	const dispatch = mouse.dispatch = { tui, opened: false, claimed: false };
	try {
		return original(raw);
	} finally {
		mouse.dispatch = previous;
		if (left && raw.release) releaseHeldView(state, !dispatch.opened, tui);
		if (isHover(input) && !dispatch.claimed) clearHover(tui);
	}
}

function holdViewForPress(tui: any, x: number, y: number): void {
	releaseHeldView(mouseState(tui), true, tui);
	try {
		const view = tui?.getPrimaryScrollView?.();
		if (!view || view.isFollowingEnd !== true || typeof view.scrollTo !== "function") return;
		// A click into the editor must not stop the transcript: Pi would show its "Jump to latest message" until the release.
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
	heldView.timer.unref?.();
}

/** Whether a press holds the view while it still shows the end. Pi would offer to jump there, as the view does not follow it. */
export function pressHoldsViewAtEnd(view: any): boolean {
	if (!mouse.holds.has(view)) return false;
	const maxTop = Math.max(0, (Number(view.contentHeight) || 0) - (Number(view.viewportHeight) || 0));
	return Number(view.scrollTop) >= maxTop;
}

/** Whether a cell of the screen lies in the scroll view. Also true if the layout does not say where that is. */
export function pressInsideScrollView(tui: any, view: any, x: number, y: number): boolean {
	const rect = scrollViewRect(tui, view);
	return !rect || (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height);
}

/** The event to pass to Pi, or undefined for a move within CLICK_SLOP_CELLS of the press. */
export function applyClickSlop<T extends RawMouseEvent>(raw: T, state: ReturnType<typeof mouseState>): T | undefined {
	if (!isLeftButton(raw)) return raw;
	const motion = isMotion(raw);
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

// In fullscreen mode Pi copies a selection from the drawn rows, borders and gutters included. It asks getSelectionColumns
// for each selected row, which tells what the rows are, and the text is made anew from them without what is marked.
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
		if (typeof text !== "string" || !rows.some((row) => row.line.includes(MARK_PREFIX))) return text;
		// Pi may have asked for other rows too.
		if (rows.length !== text.split("\n").length) return text;
		const cleaned = selectionTextWithoutChrome(rows);
		// A selection of nothing but decoration copies what is on screen.
		return cleaned && cleaned.trim() ? cleaned : text;
	});
}

type ThinkingRow = HiddenThinkingSummary | ThinkingParagraph;

function thinkingRowAt(message: any, { width, y }: TuiMouseEvent): ThinkingRow | undefined {
	let bottom = 0;
	for (const child of assistantViews.get(message.contentContainer?.children)?.children ?? []) {
		bottom += child.render(width).length;
		if (y < bottom) return child instanceof HiddenThinkingSummary || child instanceof ThinkingParagraph ? child : undefined;
	}
	return undefined;
}

function setThinkingHover(message: any, hovered: ThinkingRow | undefined): boolean {
	const previous: ThinkingRow | undefined = message[THINKING_HOVER_KEY];
	if (previous === hovered) return false;
	previous?.setHovered(false);
	hovered?.setHovered(true);
	message[THINKING_HOVER_KEY] = hovered;
	clearMessageRenderCache(assistantViews.get(message.contentContainer?.children));
	return true;
}

export const assistantMouse: MessageRenderers["mouse"] = scopedView(function (originalHandleMouse: Function, event: TuiMouseEvent) {
	const row = thinkingRowAt(this, event);
	if (event.type === "move") {
		if (row) claimClickHover(this, silent => { if (setThinkingHover(this, undefined) && !silent) requestComponentRender(this); });
		return setThinkingHover(this, row) ? { handled: true, render: true } : undefined;
	}
	// Pi's own answer to the click would bring its "Thinking…" back while the block streams.
	if (isPrimaryClick(event) && row && this.lastMessage) {
		const hide = row instanceof ThinkingParagraph && !row.folded;
		keepClickedRowInPlace(undefined, !hide, this, event);
		if (isLiveFoldableThinking(this.lastMessage)) {
			this.thinkingVisibilityOverrides.set(row.run, hide);
		} else {
			// Once finished, one summary row stands for every thinking block in the message, so clicking toggles them all together.
			const totalRuns = Array.isArray(this.lastMessage.content) ? thinkingRuns(this.lastMessage.content).length : 0;
			const count = Math.max(totalRuns, row.run + 1);
			for (let i = 0; i < count; i++) this.thinkingVisibilityOverrides.set(i, hide);
		}
		this.updateContent(this.lastMessage);
		return { handled: true };
	}
	return originalHandleMouse.call(this, event);
});

const TOOL_HOVER_KEY = Symbol.for("pi-claude-style-tools:tool-hover");

export function setToolHover(component: any, hovered: boolean): boolean {
	if (component[TOOL_HOVER_KEY] === hovered) return false;
	component[TOOL_HOVER_KEY] = hovered;
	clearToolRenderCache(component);
	return true;
}

/** Rows with a click that Pi is about to handle. It opens the row itself, and that is then left to toggleToolRowByClick. */
export const rowClicks = new WeakMap<object, TuiMouseEvent>();

export function bindToolMouse(on: BindToolMethod): void {
	on("render", originalRender => scopedView(function (this: any, width: number) {
		const lines = originalRender.call(this, width);
		if (this[TOOL_HOVER_KEY] !== true || staysClosed(this)) return lines;
		const titleIndex = lines.findIndex((line: string) => stripAnsi(line).trim().length > 0 && !/^\s*[╭╰─│]+\s*$/.test(stripAnsi(line)));
		if (titleIndex < 0) return lines;
		const rendered = lines.slice();
		rendered[titleIndex] = brightenRenderedLine(rendered[titleIndex]);
		return rendered;
	}));
	on("handleMouse", originalHandleMouse => scopedView(function (this: any, event: TuiMouseEvent) {
		if (staysClosed(this)) return undefined;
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
	}), original => function (event: TuiMouseEvent) {
		return isPrimaryClick(event) && openClickedDiff(this, event) ? { handled: true } : original.call(this, event);
	});
}

export function toggleToolRowByClick(tool: any, event: TuiMouseEvent): { handled: true } {
	const group = tool[COMPONENT_PARENT];
	if (isToolGroupComponent(group)) return group.toggle(event);
	const expanding = tool.expanded !== true;
	keepClickedRowInPlace(tool.ui, expanding, tool, event);
	tool.setExpanded(expanding);
	requestComponentRender(tool);
	return { handled: true };
}
