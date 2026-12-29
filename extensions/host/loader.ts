import { Loader } from "@earendil-works/pi-tui";
import { liveView, viewConfig, type SessionConfig } from "../session/config";
import { bindViewMethod } from "./view-method";

const INTERVAL_MS = 170;

interface Cursor {
	/** Identity of the host's frame list: a replacement starts the animation over. */
	source: unknown[];
	index: number;
	/** Host frame our index belongs to; -1 while someone else drives the loader. */
	frame: number;
	clock?: ReturnType<typeof setInterval>;
}

/**
 * Draw this session's multi-frame loaders with one glyph cycle. Empty and single-frame
 * indicators, other UIs and self-drawn components stay with Pi. The Loader constructor
 * already calls both methods, before subclass fields such as `kind` exist.
 */
export function bindLoader(config: SessionConfig, frames: readonly string[], active: () => boolean): (() => void) | undefined {
	const cursors = new WeakMap<object, Cursor>();
	const animates = (loader: any) => active() && loader.frames.length > 1;
	const cursorFor = (loader: any): Cursor => {
		let cursor = cursors.get(loader);
		const start = { source: loader.frames, index: 0, frame: loader.currentFrame };
		if (!cursor) cursors.set(loader, cursor = start);
		else if (cursor.source !== loader.frames) Object.assign(cursor, start);
		return cursor;
	};
	const releaseGlyph = bindViewMethod(Loader.prototype, "getRenderedIndicator", config, original => function () {
		if (!animates(this)) return original.call(this);
		const cursor = cursorFor(this);
		// Someone else's clock or manual steps do not advance our cursor; its frames would freeze.
		if (this.intervalId ? this.intervalId !== cursor.clock : this.currentFrame !== cursor.frame) {
			cursor.frame = -1;
			return original.call(this);
		}
		return this.spinnerColorFn(frames[cursor.index]);
	});
	const releaseClock = releaseGlyph && bindViewMethod(Loader.prototype, "restartAnimation", config, original => function () {
		if (!animates(this)) return original.call(this);
		this.stop();
		const clock = setInterval(() => {
			if (this.intervalId !== clock) return clearInterval(clock);
			const paused = this.ui?.stopped === true;
			if (!animates(this) || viewConfig(this) !== config || !liveView(config)) {
				// Hand a live instance to whoever owns it now, through any outer wrapper.
				return paused ? this.stop() : this.restartAnimation();
			}
			// Ctrl+Z and the external editor stop the TUI only for a while.
			if (paused) return;
			const cursor = cursorFor(this);
			cursor.index = (cursor.index + 1) % frames.length;
			// Keep the host's own cursor moving for wrappers that read it.
			this.currentFrame = cursor.frame = (this.currentFrame + 1) % this.frames.length;
			this.updateDisplay();
		}, INTERVAL_MS);
		clock.unref?.();
		Object.assign(cursorFor(this), { clock, frame: this.currentFrame });
		this.intervalId = clock;
	});
	if (!releaseClock) {
		releaseGlyph?.();
		return;
	}
	return () => {
		releaseClock();
		releaseGlyph();
	};
}
