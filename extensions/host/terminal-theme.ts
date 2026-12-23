// Follow the terminal's own colors (Ghostty, Rex, kitty, WezTerm, ...).
//
// Pi's built-in `system` theme already builds every color from the palette the
// terminal reports (OSC 4/10/11) and rebuilds it when the terminal announces a
// light/dark switch (DEC mode 2031). Terminals announce nothing when you switch
// between two themes of the same kind, for example from one dark Rex theme to
// another. So whenever the terminal regains focus (you went to its settings and
// came back) we ask it for its color scheme (DSR 996). Pi's own handler treats
// the reply like a light/dark report and re-reads the palette, and it only
// re-renders when the colors actually changed.

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const ENABLE_FOCUS_REPORTING = "\x1b[?1004h";
const DISABLE_FOCUS_REPORTING = "\x1b[?1004l";
const REQUEST_COLOR_SCHEME = "\x1b[?996n";
const MIN_REQUEST_INTERVAL_MS = 250;

export const SYSTEM_THEME_NAME = "system";

export interface TerminalIo {
	input: Pick<NodeJS.ReadStream, "on" | "off">;
	write(data: string): void;
}

interface FocusOwner {
	enabled: () => boolean;
	hostReports: boolean;
}

interface FocusHub {
	owners: Set<WeakRef<FocusOwner>>;
	request(): void;
	sync(): void;
}

const key = Symbol.for("pi-claude-code-ui:focus-hubs:v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<object, FocusHub> };

function createHub(io: TerminalIo, hubs: WeakMap<object, FocusHub>): FocusHub {
	const owners = new Set<WeakRef<FocusOwner>>();
	let lastRequest = -Infinity;
	let reporting = false;
	function request() {
		const now = performance.now();
		if (now - lastRequest < MIN_REQUEST_INTERVAL_MS) return;
		lastRequest = now;
		io.write(REQUEST_COLOR_SCHEME);
	}
	function stopReporting() {
		if (reporting) io.write(DISABLE_FOCUS_REPORTING);
		reporting = false;
	}
	function sync() {
		let hostReports = false;
		for (const ref of owners) {
			const owner = ref.deref();
			if (!owner) owners.delete(ref);
			else if (owner.hostReports) hostReports = true;
		}
		if (!owners.size) {
			io.input.off("data", onData);
			process.off("exit", stopReporting);
			hubs.delete(io.input);
			stopReporting();
		} else if (hostReports) {
			// Fullscreen mouse mode controls DEC 1004. Never switch it off underneath Pi.
			reporting = false;
		} else if (!reporting) {
			io.write(ENABLE_FOCUS_REPORTING);
			reporting = true;
		}
	}
	function onData(chunk: unknown) {
		const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("latin1") : "";
		if (!text.includes(FOCUS_IN)) return;
		let enabled = false;
		for (const ref of owners) {
			if (ref.deref()?.enabled()) enabled = true;
		}
		if (enabled) request();
		else if (owners.size) sync();
	}
	io.input.on("data", onData);
	if (io.input === process.stdin) process.once("exit", stopReporting);
	return { owners, request, sync };
}

/** Fullscreen Pi consumes focus before extension input handlers, so observe raw input too. */
export function startFocusResync(ui: any, enabled: () => boolean, io?: TerminalIo, hostReports = false) {
	if (!io) {
		// A data listener on piped stdin could swallow the first RPC request (#48).
		if (!process.stdin.isTTY || !process.stdout.isTTY) return;
		io = { input: process.stdin, write(data) {
			try { process.stdout.write(data); } catch { /* terminal gone */ }
		} };
	}
	const hubs = shared[key] ??= new WeakMap<object, FocusHub>();
	let hub = hubs.get(io.input);
	if (!hub) {
		hub = createHub(io, hubs);
		hubs.set(io.input, hub);
	}
	const owner = { enabled, hostReports };
	const ref = new WeakRef(owner);
	let unsubscribe: (() => void) | undefined;
	try {
		unsubscribe = ui.onTerminalInput?.((data: string) =>
			data === FOCUS_IN || data === FOCUS_OUT ? { consume: true } : undefined);
	} catch { /* not interactive */ }
	hub.owners.add(ref);
	hub.sync();
	return {
		request() { if (hub.owners.has(ref) && owner.enabled()) hub.request(); },
		setHostReporting(value: boolean) {
			if (owner.hostReports === value || !hub.owners.has(ref)) return;
			owner.hostReports = value;
			hub.sync();
		},
		dispose() {
			if (!hub.owners.delete(ref)) return;
			try { unsubscribe?.(); } catch { /* runner already disposed */ }
			hub.sync();
		},
	};
}

/** Theme name pi currently uses ("system" when it follows the terminal). */
export function activeThemeName(ui: any): string | undefined {
	try {
		const name = ui?.theme?.name;
		return typeof name === "string" ? name : undefined;
	} catch {
		return undefined;
	}
}

/** True when this pi version has the built-in terminal-palette theme. */
export function systemThemeAvailable(ui: any): boolean {
	try {
		if (activeThemeName(ui) === SYSTEM_THEME_NAME) return true;
		const themes = ui?.getAllThemes?.();
		return Array.isArray(themes) && themes.some((t: any) => t?.name === SYSTEM_THEME_NAME);
	} catch {
		return false;
	}
}
