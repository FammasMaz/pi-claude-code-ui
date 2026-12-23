import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSession, createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

// Factory-only doubles must not silently allow reads before the host binds its core.
const resolvers = [];
export const hostApi = {
	registerToolRenderer: resolver => { resolvers.push(resolver); },
	getSettings() { throw new Error("Host core not bound"); },
};

// What Pi hands a row: the last loaded plugin's choice, else the tool's own definition.
export const rowRenderers = (name, definition, resolver = resolvers.at(-1)) => resolver(name, () => definition);

// A session whose own tools have passed through the last loaded plugin. Pi does this before session_start.
export function mergedSession({ cwd = process.cwd(), sessionManager = SessionManager.inMemory(cwd), settings = readSettings() } = {}) {
	const session = {
		sessionManager, _baseToolsOverride: undefined, agent: { state: {} },
		settingsManager: SettingsManager.inMemory(settings),
		_baseToolDefinitions: new Map([["bash", createBashToolDefinition(cwd)], ["write", createWriteToolDefinition(cwd)], ["edit", createEditToolDefinition(cwd)]]),
		getToolDefinition: name => session._baseToolDefinitions.get(name),
		getActiveToolNames: () => [...session._baseToolDefinitions.keys()],
	};
	AgentSession.prototype[Symbol.for("pi-claude-code-ui:registry-forwarder:v2")].owners.get(resolvers.at(-1))(session);
	return session;
}
export const mergedTool = (name, options) => mergedSession(options).getToolDefinition(name);
const readSettings = () => {
	try { return JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8")); } catch { return {}; }
};

// Only its color tells the state of the dot before an agent or a nested call: here it gets a sign.
export function nameStepDots(text) {
	const theme = globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")];
	return [["success", "✓"], ["error", "✗"], ["muted", "…"]].reduce((named, [color, sign]) => named.replaceAll(`${theme.getFgAnsi(color)}\x1b[1m●\x1b[39m\x1b[22m`, sign), text);
}

// Use the same editor attachment as Pi so running rows belong to a live TUI.
export async function startToolSession(handlers, tui, sessionManager = {}) {
	const ctx = {
		mode: "tui", hasUI: true, sessionManager, isProjectTrusted: () => false,
		ui: {
			// Pi's own one is live, too.
			get theme() { return globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")]; },
			notify() {}, getEditorComponent: () => () => ({ render: () => [] }),
			setEditorComponent: factory => factory(tui, {}, {}),
		},
	};
	const fire = async event => {
		for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
	};
	await fire("session_start");
	await fire("agent_start");
	return async () => {
		await fire("agent_end");
		await fire("session_shutdown");
	};
}
