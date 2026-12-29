import { basename } from "node:path";
import { AgentSession, getShellConfig, type ExtensionAPI, type SettingsManager, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { configs } from "../session/config";
import { pluginSettings } from "../settings/settings";
import { enhanceBaseTools, type Enhance } from "./base-tools";

/** Whether commands run in a real bash with nothing put in front of them. Looking for the shell may start processes. */
export function plainShell(settings: SettingsManager): () => boolean {
	const prefix = settings.getShellCommandPrefix(), path = settings.getShellPath();
	let plain: boolean | undefined;
	return () => {
		if (plain !== undefined) return plain;
		try {
			plain = !prefix && /^bash(?:\.exe)?$/i.test(basename(getShellConfig(path).shell));
		} catch {
			plain = false;
		}
		return plain;
	};
}

const key = Symbol.for("pi-claude-code-ui:registry-forwarder:v2");
type Refresh = (this: AgentSession, options?: { includeAllExtensionTools?: boolean; activeToolNames?: string[] }) => void;
type Capture = (session: AgentSession) => void;
interface Forwarder {
	version: 1;
	owners: WeakMap<ToolRendererResolver, Capture>;
	original: Refresh;
	refresh: Refresh;
}

const proto = AgentSession.prototype as unknown as { _refreshToolRegistry: Refresh; [key]?: Forwarder };

function createForwarder(original: Refresh): Forwarder {
	const owners = new WeakMap<ToolRendererResolver, Capture>();
	function refresh(this: AgentSession, ...args: Parameters<Refresh>) {
		try {
			const options = args[0];
			if (options?.includeAllExtensionTools === true && Array.isArray(options.activeToolNames)) {
				for (const ext of this.resourceLoader.getExtensions().extensions) {
					// Both entry points register one, and either may come first.
					for (const resolver of ext.toolRenderers ?? []) owners.get(resolver)?.(this);
				}
			}
		} catch { /* Missing snapshots are handled at session_start. */ }
		return original.apply(this, args);
	}
	return { version: 1, owners, original, refresh };
}

function captureSettings({ sessionManager, settingsManager, thinkingLevel }: AgentSession): void {
	const { managers } = configs();
	managers.delete(sessionManager);
	// Pi binds getSettings to this exact manager. Avoid retaining a shared loader's API.
	const values = pluginSettings(settingsManager.getSettings());
	const trusted = settingsManager.isProjectTrusted();
	const projectValues = trusted ? pluginSettings(settingsManager.getProjectSettings()) : {};
	const projectKeys = new Set(Object.keys(projectValues));
	managers.set(sessionManager, { values, trusted, projectKeys, projectValues, thinkingLevel, plainShell: plainShell(settingsManager), saveTheme: (setting) => settingsManager.setTheme(setting) });
}

function findForwarder(): Forwarder | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(proto, "_refreshToolRegistry");
	if (!descriptor?.writable || typeof descriptor.value !== "function") return undefined;
	if (!(key in proto)) {
		if (!Object.isExtensible(proto)) return undefined;
		Object.defineProperty(proto, key, { value: createForwarder(descriptor.value) });
	}
	const state = proto[key];
	return state?.version === 1 && state.owners instanceof WeakMap && typeof state.refresh === "function" ? state : undefined;
}

// Last factory operation. The resolver also identifies this instance among a session's extensions.
export function observeMerge(pi: ExtensionAPI, resolver: ToolRendererResolver = (_, next) => next(), enhancers?: Record<string, Enhance>): void {
	// Rows are drawn even on a host whose private merge we do not recognize.
	const state = findForwarder();
	state?.owners.set(resolver, session => {
		captureSettings(session);
		if (!enhancers) return;
		const { enhanced } = configs();
		const problem = enhanceBaseTools(session, enhancers);
		// A second copy of the plugin finds the work done and must not hide what the first one met.
		if (problem || !enhanced.has(session.sessionManager)) enhanced.set(session.sessionManager, { problem });
	});
	try {
		pi.registerToolRenderer(resolver);
	} catch (error) {
		state?.owners.delete(resolver);
		throw error;
	}
	if (state && proto._refreshToolRegistry === state.original) proto._refreshToolRegistry = state.refresh;
}
