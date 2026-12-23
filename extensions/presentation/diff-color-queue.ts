import type { BundledLanguage } from "shiki";

import type { ParsedDiff } from "../diff/lines";
import { configs, liveView } from "../session/config";
import { isFullscreen, outsideSession } from "../session/scope";
import { coloringOf, forgetFailures, type DiffColoring, type Shown, type Task } from "./diff-colors";

// When the colors of diffs are worked out, so that Pi stays responsive, and how long they are kept.

/** How long colors may hold up a frame, and later each turn of the event loop. */
const SLICE_MS = 8;
/** Lines kept colored, some 300 bytes each, so that a resize does not start over. */
const MAX_KEPT_LINES = 200_000;
/** Between two rounds of redraws in fullscreen mode. */
const PUBLISH_MS = 100;

/** How often a diff got more colors after it was drawn. Kept apart from the colors: rows stay right when those are dropped. */
const revisions = new WeakMap<ParsedDiff, number>();
/** How many lines of each were colored when a row last stopped waiting for it, the longest unused first. */
const kept = new Map<WeakRef<DiffColoring>, number>();
let keptLines = 0;

/** A row that is to show the colors of a diff. */
interface Wait extends Task {
	isLive: () => boolean;
	/** Rows may get their colors one after another: a change above the screen costs nothing. */
	fullscreen: boolean;
	redraw: () => void;
}

/** By the state that Pi keeps for each row. */
const jobs = new Map<DiffColoring, Map<object, Wait>>();
/** Done since the last round of redraws: the colors, and the rows that waited for them. */
let colored = new Set<DiffColoring>();
let finished = new Map<object, Wait>();
let publishedAt = 0;
let scheduled = false;
let frameEnd = 0;

/** Drops the longest unused, but none that a row waits for: it would all be worked out twice. */
function trim(): void {
	for (const [oldest, lines] of kept) {
		if (keptLines <= MAX_KEPT_LINES || kept.size === 1) return;
		const unused = oldest.deref();
		if (unused && (jobs.has(unused) || colored.has(unused))) continue;
		kept.delete(oldest);
		keptLines -= lines;
		unused?.drop();
	}
}

/** The row does not wait for these colors any longer. */
function stopWaiting(coloring: DiffColoring, row: object): void {
	const rows = jobs.get(coloring);
	rows?.delete(row);
	if (rows?.size === 0) jobs.delete(coloring);
	const { ref, size } = coloring;
	keptLines += size - (kept.get(ref) ?? 0);
	kept.delete(ref);
	if (size > 0) kept.set(ref, size);
}

/** All rows of a frame share its time. They are drawn by the end of it, and only then are colors dropped. */
function startFrame(): void {
	if (frameEnd) return;
	const start = performance.now();
	frameEnd = start + SLICE_MS;
	outsideSession(() => setImmediate(() => {
		frameEnd = 0;
		// Not if colors were published in this frame: the rows that waited for them are not drawn yet.
		if (publishedAt < start) trim();
	}));
}

function schedule(): void {
	if (scheduled || (jobs.size === 0 && finished.size === 0)) return;
	scheduled = true;
	outsideSession(() => setImmediate(run));
}

function run(): void {
	scheduled = false;
	const until = performance.now() + SLICE_MS;
	// The latest first: that is where the reader mostly is.
	for (const [coloring, rows] of [...jobs].reverse()) {
		for (const [row, wait] of rows) {
			const state = wait.isLive() ? coloring.work(wait, until, schedule) : undefined;
			if (state === "late") {
				publishEarly();
				return schedule();
			}
			if (state === "loading") continue;
			if (state === "done") {
				colored.add(coloring);
				finished.set(row, wait);
			}
			stopWaiting(coloring, row);
		}
	}
	if (jobs.size > 0) return publishEarly();
	forgetFailures();
	publish();
}

/** In regular mode a change above the screen makes Pi write the whole transcript again, so all rows wait for the last. */
function publishEarly(): void {
	if (performance.now() - publishedAt >= PUBLISH_MS && [...finished.values()].every(({ fullscreen }) => fullscreen)) publish();
}

/** Once per row, which may have hundreds of diffs and is built anew each time. */
function publish(): void {
	for (const { diff } of colored) revisions.set(diff, coloringRevision(diff) + 1);
	const waits = [...finished.values()].filter((wait) => wait.isLive());
	colored = new Set();
	finished = new Map();
	if (waits.length === 0) return;
	publishedAt = performance.now();
	for (const { redraw } of waits) redraw();
}

/** The row does not wait for colors any longer, or not for those of one diff. */
export function stopColoring(row: object, diff?: ParsedDiff): void {
	for (const [coloring, rows] of jobs) if (rows.has(row) && (!diff || coloring.diff === diff)) stopWaiting(coloring, row);
	if (!diff) finished.delete(row);
	startFrame();
}

/** Changes when `diffColoring` has more to offer than it had for the last drawing. */
export const coloringRevision = (diff: ParsedDiff): number => revisions.get(diff) ?? 0;

/**
 * The colors for a drawing, as far as there is time to work them out at once. The rest follows when Pi is idle, and then
 * `redraw` is called, once for all diffs of the same `row`. Without a live view nothing follows. An HTML export, which is
 * drawn only once, has them `atOnce` as far as the language is loaded.
 */
export function diffColoring(diff: ParsedDiff, language: BundledLanguage | undefined, shown: Shown, row: object, redraw: () => void, atOnce = false): DiffColoring {
	const coloring = coloringOf(diff, language);
	const scope = configs().scope.getStore();
	const isLive = () => coloring.isCurrent && !!scope?.view && !!liveView(scope.config, scope.view);
	const live = isLive();
	if (live) startFrame();
	const wait: Wait = { shown, compared: 0, isLive, fullscreen: isFullscreen(), redraw };
	const state = coloring.work(wait, live ? frameEnd : atOnce ? Infinity : 0, live ? schedule : undefined);
	let rows = jobs.get(coloring);
	// A row that waits already has shown some of this diff without colors. Even if all is there by now, it is drawn again.
	if (!live || (state === "done" && !rows?.has(row))) stopWaiting(coloring, row);
	else {
		configs().coloring = jobs;
		if (!rows) jobs.set(coloring, rows = new Map());
		rows.set(row, wait);
		schedule();
	}
	if (!live) trim();
	return coloring;
}
