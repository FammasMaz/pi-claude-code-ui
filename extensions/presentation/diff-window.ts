import { getKeybindings, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { markedToOpen } from "./ansi";
import { mountedContainers } from "./components";
import { stopColoring } from "./diff-color-queue";
import { displayed } from "./diff-colors";
import { diffSheet, diffSummaryWithMeta, isDrawable, type Sheet, type WholeDiff } from "./diff-view";
import { palette, renderTheme, resolveDiffColors } from "./palette";
import type { RowState } from "./row-state";
import { countDiffHunks } from "../diff/lines";
import { liveView, viewConfig, type SessionConfig } from "../session/config";
import { inView } from "../session/scope";

export const ROW_DIFFS = Symbol.for("pi-claude-code-ui:row-diffs:v1");
/** Drawn together, so that most steps of a scroll have their lines already. */
const CHUNK = 64;
/** Drawn lines to hold on to. */
const MAX_ITEMS = 32 * CHUNK;

/** Tells which diffs a row has, in the order of its blocks. `state` is what Pi keeps for the row. */
export function offerDiffs(state: RowState, diffs: () => WholeDiff[]): void {
	state[ROW_DIFFS] = diffs;
}

/** Every diff in the transcript, the latest last. */
function* transcriptDiffs(root: unknown): Generator<{ row: any; index: number; shown: WholeDiff }> {
	for (const node of mountedContainers(root)) {
		for (const row of node.children) {
			const { rendererState, result } = row;
			let diffs: WholeDiff[] = [];
			try {
				diffs = rendererState?.[ROW_DIFFS]?.() ?? [];
			} catch { /* A record that makes no sense must not hide the others. */ }
			for (const [index, shown] of diffs.entries()) {
				if (!isDrawable(shown.diff) || shown.diff.lines.length === 0) continue;
				yield { row, index, shown: result?.isError ? { ...shown, title: `${shown.title} (failed)` } : shown };
			}
		}
	}
}

const windows = new WeakMap<SessionConfig, () => void>();

/** Opens the latest diff, or the one that is number `index` of a row. False when there is none. */
export function openDiffWindow(config: SessionConfig, row?: unknown, index?: number): boolean {
	const tui = liveView(config) as TUI | undefined;
	const diffs = tui ? [...transcriptDiffs(tui)] : [];
	const at = row ? diffs.findIndex((entry) => entry.row === row && entry.index === index) : diffs.length - 1;
	if (!tui || at < 0) return false;
	closeDiffWindow(config);
	const component = new DiffWindow(tui, config, diffs.map(({ shown }) => shown), at);
	const overlay = tui.showOverlay(component, { width: "100%", maxHeight: "100%", anchor: "top-left" });
	windows.set(config, () => {
		windows.delete(config);
		stopColoring(component);
		overlay.hide();
	});
	return true;
}

/** Pi only closes the windows of `ctx.ui.custom` when a session ends. */
export function closeDiffWindow(config: SessionConfig): void {
	windows.get(config)?.();
}

/** A click on the row that says how much of an open diff is not shown. */
export function openClickedDiff(row: any, event: TuiMouseEvent): boolean {
	const index = row.expanded && row.rendererState?.[ROW_DIFFS] ? markedToOpen(row.render(event.width)[event.y] ?? "") : undefined;
	const config = viewConfig(row);
	return index !== undefined && !!config && openDiffWindow(config, row, index);
}

/** A whole diff over the transcript. Only what is on screen gets drawn. */
class DiffWindow implements Component {
	private readonly tui: TUI;
	private readonly config: SessionConfig;
	private readonly diffs: WholeDiff[];
	private at: number;
	private sheet?: Sheet;
	/** With and without what a narrow window has no room for. */
	private summaries: string[] = [];
	/** The rows of what was drawn of the sheet. */
	private items = new Map<number, string[]>();
	/** The first row on screen: an item of the sheet, and which of its rows. */
	private top = { item: 0, row: 0 };
	/** What stays in view when the size or the layout changes, until the next key: the end, or the line at the top. */
	private place?: "end" | number;
	private width: number;
	private height: number;

	constructor(tui: TUI, config: SessionConfig, diffs: WholeDiff[], at: number) {
		this.tui = tui;
		this.config = config;
		this.diffs = diffs;
		this.at = at;
		this.width = tui.terminal.columns;
		this.height = this.rows;
	}

	private get rows(): number {
		return Math.max(1, this.tui.terminal.rows - 2);
	}

	render(width: number): string[] {
		return inView(this.config, () => this.draw(width));
	}

	/** Whatever changes how a diff is drawn changes the version of its sheet. */
	invalidate(): void {}

	handleInput(data: string): void {
		const keys = getKeybindings();
		// Whatever keys are configured, there must be a way out.
		if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "escape")) return closeDiffWindow(this.config);
		if (keys.matches(data, "tui.select.up")) this.scroll(-1);
		else if (keys.matches(data, "tui.select.down")) this.scroll(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.scroll(-Math.max(1, this.height - 1));
		else if (keys.matches(data, "tui.select.pageDown")) this.scroll(Math.max(1, this.height - 1));
		else if (matchesKey(data, "home")) this.show(this.at);
		else if (matchesKey(data, "end")) this.show(this.at, true);
		else if (matchesKey(data, "left")) this.show(this.at - 1);
		else if (matchesKey(data, "right")) this.show(this.at + 1);
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		// The rest is Pi's: it selects text. Nothing behind the window sees it.
		if (event.type !== "wheel") return undefined;
		this.scroll(event.wheelDelta ?? 0);
		return { handled: true };
	}

	private show(at: number, end = false): void {
		if (at < 0 || at >= this.diffs.length) return;
		if (at !== this.at) {
			stopColoring(this);
			this.at = at;
			this.sheet = undefined;
		}
		this.place = end ? "end" : undefined;
		this.top = end ? { item: Infinity, row: Infinity } : { item: 0, row: 0 };
		this.tui.requestRender();
	}

	private scroll(rows: number): void {
		inView(this.config, () => {
			// There may have been no drawing since the last key.
			this.prepare();
			this.place = undefined;
			this.step(rows);
		});
		this.tui.requestRender();
	}

	/** Leaves no empty rows below the end. */
	private settle(): void {
		const { top } = this, { size } = this.sheet!;
		top.item = Math.min(top.item, size - 1);
		top.row = Math.min(top.row, this.rowsOf(top.item).length - 1);
		let missing = this.height + top.row;
		for (let item = top.item; item < size && missing > 0; item++) missing -= this.rowsOf(item).length;
		if (missing > 0) this.step(-missing);
	}

	private step(rows: number): void {
		const { top } = this, { size } = this.sheet!;
		for (let left = Math.abs(rows); left > 0;) {
			const inItem = rows < 0 ? top.row : this.rowsOf(top.item).length - 1 - top.row;
			const step = Math.min(left, inItem);
			top.row += rows < 0 ? -step : step;
			if ((left -= step) === 0) return;
			if (rows < 0 ? top.item === 0 : top.item === size - 1) return;
			top.item += rows < 0 ? -1 : 1;
			top.row = rows < 0 ? this.rowsOf(top.item).length - 1 : 0;
			left--;
		}
	}

	private rowsOf(item: number): string[] {
		if (!this.items.has(item)) {
			if (this.items.size >= MAX_ITEMS) this.items.clear();
			const from = item - item % CHUNK;
			this.sheet!.draw(from, Math.min(this.sheet!.size, from + CHUNK)).forEach((rows, i) => this.items.set(from + i, rows));
		}
		return this.items.get(item)!;
	}

	/** Brings the sheet and the place in it up to date. */
	private prepare(): Sheet {
		resolveDiffColors(renderTheme());
		const shown = this.diffs[this.at], { diff } = shown;
		const { sheet: last } = this, sheet = diffSheet(shown, this.width, last, this, () => this.tui.requestRender());
		if (sheet !== last) {
			if (last && last.layout !== sheet.layout && this.top.item < last.size) this.place ??= last.lineOf(this.top.item);
			this.sheet = sheet;
			this.items.clear();
			this.summaries = [
				diffSummaryWithMeta(diff.added, diff.removed, countDiffHunks(diff), sheet.layout, diff),
				diffSummaryWithMeta(diff.added, diff.removed, 0, "", diff),
			];
		}
		if (this.place === "end") this.top = { item: Infinity, row: Infinity };
		else if (this.place !== undefined) this.top = { item: sheet.itemOf(this.place), row: 0 };
		this.settle();
		return sheet;
	}

	private draw(width: number): string[] {
		this.width = width;
		this.height = this.rows;
		const sheet = this.prepare(), { top } = this;
		const rows: string[] = [];
		let item = top.item, hidden = 0;
		for (let from = top.row; item < sheet.size && rows.length < this.height; item++, from = 0) {
			const all = this.rowsOf(item), to = Math.min(all.length, from + this.height - rows.length);
			for (let i = from; i < to; i++) rows.push(all[i]);
			hidden = all.length - to;
		}
		const isAtEnd = item === sheet.size && hidden === 0;
		// Not for a diff that fits in the window: in a lower one it stays at its start.
		if (isAtEnd && top.item + top.row > 0) this.place ??= "end";
		while (rows.length < this.height) rows.push(" ".repeat(width));

		const colors = palette(), dim = (text: string) => `${colors.FG_DIM}${text}${colors.D_RST}`;
		const several = this.diffs.length > 1;
		const progress = isAtEnd ? "end" : `${Math.floor(100 * top.item / sheet.size)}%`;
		const title = displayed(this.diffs[this.at].title), place = several ? dim(`${this.at + 1} of ${this.diffs.length}`) : "";
		// The name gives way before the numbers, and first what is only nice to know.
		const room = width - visibleWidth(place) - 5, [full, brief] = this.summaries;
		const summary = visibleWidth(title) + visibleWidth(full) <= room ? full : brief;
		const name = truncateToWidth(title, Math.max(0, room - visibleWidth(summary)), "…");
		return [
			line(` \x1b[1m${name}\x1b[22m  ${summary}`, place, width),
			...rows,
			line(dim(` ↑↓ PgUp PgDn Home End scroll${several ? " • ←→ earlier and later diffs" : ""} • Esc close`), dim(progress), width),
		];
	}
}

function line(left: string, right: string, width: number): string {
	const room = Math.max(0, width - visibleWidth(right) - 2);
	return truncateToWidth(`${truncateToWidth(left, room, "…", true)} ${right} `, width, "", true);
}
