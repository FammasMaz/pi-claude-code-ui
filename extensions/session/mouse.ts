interface PendingReveal {
	view: any;
	/** Row top in transcript content lines, when known. */
	top?: number;
	component: any;
	width: number;
	until: number;
}

interface MouseState {
	owner?: WeakRef<{ readonly active: boolean }>;
	ui?: WeakRef<Screen>;
	root?: WeakRef<object>;
	press?: { x: number; y: number; dragging: boolean };
	held?: { view: any; top: number; timer?: ReturnType<typeof setTimeout> };
	hover?: { owner: object; clear: (silent?: boolean) => void };
	reveal?: PendingReveal;
}

interface MouseRegistry {
	screens: WeakMap<object, MouseState>;
	holds: WeakSet<object>;
	reveals: WeakMap<object, MouseState>;
	// Only set during synchronous host dispatch. Assistant components have no ui.
	dispatch?: { tui: any; opened: boolean; claimed: boolean };
}

type Screen = { terminal?: object; children?: object };

const key = Symbol.for("pi-claude-code-ui:mouse:v2");
const shared = globalThis as typeof globalThis & { [key]?: MouseRegistry };
export const mouse: MouseRegistry = shared[key] ??= {
	screens: new WeakMap(), holds: new WeakSet(), reveals: new WeakMap(),
};

export function mouseState(tui: Screen): MouseState {
	const key = tui.terminal ?? tui;
	let state = mouse.screens.get(key);
	if (!state) {
		state = {};
		mouse.screens.set(key, state);
	}
	return state;
}

// InteractiveMode supplies a stable proxy but dispatches on the current renderer.
// Mode switches keep the terminal and replace the renderer's children array.
export function ownsMouse(tui: Screen): boolean {
	const state = mouse.screens.get(tui.terminal ?? tui);
	const ui = state?.ui?.deref();
	if (!ui || !state?.owner?.deref()?.active) return false;
	if (ui !== tui && (!tui.children || ui.children !== tui.children)) return false;
	if (state.root?.deref() !== tui.children) {
		retire(state);
		state.root = tui.children && new WeakRef(tui.children);
	}
	return true;
}

export function bindMouse(tui: Screen, runtime: { readonly active: boolean }): () => void {
	const key = tui.terminal ?? tui;
	const previous = mouse.screens.get(key);
	if (previous) retire(previous);
	const state = { owner: new WeakRef(runtime), ui: new WeakRef(tui), root: tui.children && new WeakRef(tui.children) };
	mouse.screens.set(key, state);
	return () => {
		if (mouse.screens.get(key) !== state) return;
		mouse.screens.delete(key);
		retire(state);
	};
}

export function releaseHeldView(state: MouseState, follow: boolean, tui?: any): void {
	const held = state.held;
	if (!held) return;
	state.held = undefined;
	mouse.holds.delete(held.view);
	if (held.timer) clearTimeout(held.timer);
	if (!follow) return;
	try {
		const view = held.view;
		if (view.isFollowingEnd === true || typeof view.scrollToEnd !== "function") return;
		// Still where the press left it, or still at the end (a layout change while held, e.g. a
		// status row disappearing, clamps scrollTop without any intentional scrolling).
		const maxTop = Math.max(0, (Number(view.contentHeight) || 0) - (Number(view.viewportHeight) || 0));
		if (view.scrollTop === held.top || view.scrollTop === maxTop) {
			view.scrollToEnd();
			tui?.requestRender?.();
		}
	} catch { /* view gone */ }
}

function retire(state: MouseState): void {
	releaseHeldView(state, true);
	if (state.reveal && mouse.reveals.get(state.reveal.view) === state) mouse.reveals.delete(state.reveal.view);
	state.hover?.clear(true);
	state.hover = undefined;
	state.press = undefined;
	state.reveal = undefined;
}
