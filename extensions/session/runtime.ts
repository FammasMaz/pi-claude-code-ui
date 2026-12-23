import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { startFocusResync } from "../host/terminal-theme";
import { ToolAnimation } from "./tool-animation";
import { bindMouse } from "./mouse";
import { bindView, liveView, sessionConfig, type SessionConfig } from "./config";
import { clicksReach } from "./scope";
import type { bindTerminal } from "../host/terminal";

export class SessionRuntime {
	private ctx?: ExtensionContext;
	private config?: SessionConfig;
	private releaseTerminal?: () => void;
	private releaseComponents?: () => void;
	private releaseView?: () => void;
	private releaseMouse?: () => void;
	private focus?: ReturnType<typeof startFocusResync>;
	private hostReports = false;
	private animation?: ToolAnimation;
	private readonly timers = new Set<ReturnType<typeof setTimeout>>();
	private readonly filter: (data: string) => string;

	constructor(ctx: ExtensionContext, clean: (data: string) => string) {
		this.ctx = ctx;
		this.config = sessionConfig(ctx.sessionManager);
		if (this.config) this.config.runtime = new WeakRef(this);
		this.filter = data => this.active ? clean(data) : data;
	}

	get active(): boolean {
		// Bare SDK dispose() invalidates the runner without emitting session_shutdown.
		try {
			return this.ctx?.hasUI === true;
		} catch {
			this.dispose();
			return false;
		}
	}

	get tui(): TUI | undefined {
		return this.config && liveView(this.config) as TUI | undefined;
	}

	attach(tui: TUI, bind: typeof bindTerminal, bindComponents: (config: SessionConfig) => () => void): boolean {
		if (!this.active || !this.config || this.config.runtime?.deref() !== this) return false;
		// Re-chaining the editor is not a new session. Width observers, running
		// rows and deferred work must keep the same attachment token.
		if (this.releaseView && liveView(this.config) === tui) return false;
		this.releaseComponents?.();
		this.releaseTerminal?.();
		this.releaseView?.();
		this.releaseMouse?.();
		this.releaseMouse = bindMouse(tui, this);
		this.releaseView = bindView(tui, this.config);
		this.releaseComponents = bindComponents(this.config);
		this.releaseTerminal = bind(tui.terminal, this.filter);
		this.syncFocusReporting();
		return true;
	}

	startAnimation(): void {
		const config = this.config;
		if (!config || !this.active || this.animation) return;
		this.animation = new ToolAnimation(() => this.active && !!liveView(config));
		config.animation = new WeakRef(this.animation);
	}

	stopAnimation(): void {
		const config = this.config;
		if (config && config.animation?.deref() === this.animation) config.animation = undefined;
		this.animation?.stop();
		this.animation = undefined;
	}

	// Pi switches the renderer behind a stable TUI proxy without rebuilding
	// the editor. Only Pi owns DEC 1004 in fullscreen mouse mode.
	syncFocusReporting(): void {
		const tui = this.config?.view?.deref() as TUI | undefined;
		if (!tui) return;
		this.hostReports = clicksReach(tui);
		this.focus?.setHostReporting(this.hostReports);
	}

	followFocus(request: boolean): void {
		if (!this.ctx || !this.active) return;
		this.syncFocusReporting();
		this.focus ??= startFocusResync(this.ctx.ui, () => this.active, undefined, this.hostReports);
		if (request) this.focus?.request();
	}

	stopFocus(): void {
		if (this.focus) this.syncFocusReporting();
		this.focus?.dispose();
		this.focus = undefined;
	}

	defer(run: () => void, delay: number): void {
		if (!this.active) return;
		const view = this.config?.view;
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			if (this.active && (!view || (this.config && liveView(this.config, view)))) run();
		}, delay);
		timer.unref();
		this.timers.add(timer);
	}

	dispose(): void {
		this.stopAnimation();
		this.stopFocus();
		this.ctx = undefined;
		this.config = undefined;
		for (const timer of this.timers) clearTimeout(timer);
		this.timers.clear();
		this.releaseMouse?.();
		this.releaseMouse = undefined;
		this.releaseComponents?.();
		this.releaseComponents = undefined;
		this.releaseView?.();
		this.releaseView = undefined;
		this.releaseTerminal?.();
		this.releaseTerminal = undefined;
	}
}
