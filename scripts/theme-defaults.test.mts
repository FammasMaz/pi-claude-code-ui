import { hostApi, rowRenderers, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Defaults that need no configuration: pi follows the terminal's colors, and branch
// connectors are a faint mark that stays visible on dark and light themes.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "theme-defaults-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const settingsPath = join(agentDir, "settings.json");
writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
const settings = () => JSON.parse(readFileSync(settingsPath, "utf8"));

const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { Container } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
const { contrastRatio, terminalDefaultColors } = await import("../extensions/presentation/theme-colors.ts");
themes.initTheme("dark", false);

const tools = new Map<string, any>();
const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
const commands = new Map<string, any>();
const fakePi = {
	...hostApi,
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerCommand: (name: string, command: any) => commands.set(name, command),
	registerShortcut() {},
	on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	getThinkingLevel: () => "off",
	getAllTools: () => [...tools.values()],
};
(await import("../extensions/index.ts")).default(fakePi as any);

// Pi's interactive UI as extensions see it: the active theme (with its name), the
// installed themes, and setTheme().
let active = "dark";
let hasSystemTheme = true;
const setThemeCalls: string[] = [];
const notes: Array<{ message: string; type?: string }> = [];
const ui = {
	theme: new Proxy({}, { get: (_target, prop) => (prop === "name" ? active : Reflect.get(themes.theme as any, prop)) }),
	getAllThemes: () => [{ name: "dark" }, { name: "light" }, ...(hasSystemTheme ? [{ name: "system" }] : [])],
	setTheme(name: string) {
		setThemeCalls.push(name);
		active = name;
		return { success: true };
	},
	notify(message: string, type?: string) {
		notes.push({ message, type });
	},
	onTerminalInput: () => () => {},
	setToolsExpanded() {},
	getToolsExpanded: () => false,
	invalidate() {},
	requestRender() {},
};
const ctx = { hasUI: true, ui, mode: "tui", sessionManager: {}, isProjectTrusted: () => false };
async function sessionStart() {
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
}

test.after(() => {
	for (const handler of handlers.get("session_shutdown") ?? []) handler({ reason: "quit" }, ctx);
	themes.setTheme("dark", false);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

/** What a user has saved, and the theme that Pi shows when the session starts. */
function prepare(saved: object, theme = "dark") {
	writeFileSync(settingsPath, JSON.stringify(saved));
	active = theme;
}

test.beforeEach(() => {
	prepare({ theme: "dark" });
	hasSystemTheme = true;
	setThemeCalls.length = notes.length = 0;
	ctx.sessionManager = {};
});

test("terminal colors stay quiet on pi versions without the system theme", async () => {
	hasSystemTheme = false;
	await sessionStart();
	assert.deepEqual(setThemeCalls, []);
	assert.deepEqual(notes.filter((n) => n.type === "error"), [], "no error at startup when nobody asked for it");
});

test("pi --use-theme still picks the theme for that run", async () => {
	process.argv.push("--use-theme", "light");
	try {
		await sessionStart();
	} finally {
		process.argv.splice(-2, 2);
	}
	assert.deepEqual(setThemeCalls, []);
});

test("by default pi switches to the terminal's colors and remembers the previous theme", async () => {
	await sessionStart();
	assert.deepEqual(setThemeCalls, ["system"]);
	assert.equal(settings().terminalThemePrevious, "dark");
	assert.equal(settings().terminalTheme, undefined, "the default is not written to the settings file");
	assert.ok(!notes.some((n) => n.message.includes("/cc-theme terminal off")), "notice waits for the transcript to render");
	await new Promise((done) => setTimeout(done, 5));
	assert.ok(notes.some((n) => n.message.includes("/cc-theme terminal off")), "says how to turn it off");

	await sessionStart();
	assert.deepEqual(setThemeCalls, ["system"], "already on the system theme: nothing to do");
});

test("/cc-theme terminal off restores the previous theme and keeps it across starts", async () => {
	prepare({ theme: "system", terminalThemePrevious: "dark" }, "system");
	await commands.get("cc-theme").handler("terminal off", ctx);
	assert.deepEqual(setThemeCalls, ["dark"]);
	assert.equal(settings().terminalTheme, false, "off is stored explicitly, since unset means on");

	await sessionStart();
	assert.deepEqual(setThemeCalls, ["dark"], "the next start leaves the theme alone");
});

test("/cc-theme terminal on switches back", async () => {
	prepare({ theme: "dark", terminalTheme: false });
	await commands.get("cc-theme").handler("terminal on", ctx);
	assert.deepEqual(setThemeCalls, ["system"]);
	assert.equal(settings().terminalTheme, true);
});

test("/cc-theme terminal off keeps a light/dark pair, and what it could not restore", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const manager = {}, saved: string[] = [];
	const config = { values: {}, trusted: false, projectKeys: new Set<string>(), saveTheme: (setting: string) => saved.push(setting) };
	configs().managers.set(manager, config);
	const previous = { terminalThemePrevious: "light/dark" };
	prepare(previous, "system");
	await commands.get("cc-theme").handler("terminal off", { ...ctx, sessionManager: manager, ui: { ...ui, setTheme: () => ({ success: false }) } });
	assert.deepEqual(settings(), { terminalTheme: false, ...previous });
	await commands.get("cc-theme").handler("terminal off", { ...ctx, sessionManager: manager });
	assert.deepEqual(saved, ["light/dark"], "after Pi has saved the one that is shown");
	assert.deepEqual(settings(), { terminalTheme: false });
	assert.match(notes.at(-1)!.message, /restored theme "light\/dark"/);
	// A trusted project with the same theme: Pi then finds nothing to save, and the user's settings would stay on "system".
	saved.length = 0;
	prepare({ terminalThemePrevious: "dark" }, "system");
	await commands.get("cc-theme").handler("terminal off", { ...ctx, sessionManager: manager });
	assert.deepEqual([active, saved], ["dark", ["dark"]]);
	assert.deepEqual(settings(), { terminalTheme: false });
	for (const [saveTheme, given] of [[config.saveTheme, "light / dark"], [undefined, "light/dark"]] as const) {
		saved.length = 0;
		Object.assign(config, { saveTheme });
		prepare({ terminalThemePrevious: given }, "system");
		await commands.get("cc-theme").handler("terminal off", { ...ctx, sessionManager: manager });
		assert.equal(active, "dark");
		assert.deepEqual(saved, saveTheme ? [given] : []);
		assert.match(notes.at(-1)!.message, saveTheme ? /theme "light \/ dark"/ : /theme "dark" of "light\/dark"; pick the pair again/);
	}
	prepare({ terminalThemePrevious: "light/system" }, "system");
	await commands.get("cc-theme").handler("terminal off", { ...ctx, sessionManager: manager });
	assert.equal(settings().terminalThemePrevious, "light/system", "still to be restored");
});

test("another tool style mixes the diff colors anew", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const { palette } = await import("../extensions/presentation/palette.ts");
	const manager = {}, config = { values: {}, trusted: false, projectKeys: new Set<string>() };
	configs().managers.set(manager, config);
	const added = async (style: string) => {
		await commands.get("cc-tools").handler(style, { ...ctx, sessionManager: manager });
		return configs().scope.run({ config, view: false }, () => palette().BG_ADD);
	};
	const transparent = await added("transparent");
	assert.notEqual(await added("default"), transparent);
	assert.equal(await added("transparent"), transparent);
});

test("failed theme switch restores user file without replacing the project preference", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const manager = {};
	const values = { terminalTheme: false };
	configs().managers.set(manager, { values, trusted: true, projectKeys: new Set(["terminalTheme"]) });
	const before = settings();
	const failing = { ...ctx, sessionManager: manager, ui: {
		...ui, theme: { name: "dark" }, setTheme: () => ({ success: false, error: "unavailable" }),
	} };
	await commands.get("cc-theme").handler("terminal on", failing);
	assert.match(notes.at(-1)!.message, /Could not switch/);
	assert.deepEqual(settings(), before);
	assert.deepEqual(values, { terminalTheme: false });
});

test("an off-tree child inherits its parent render scope", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const parent = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const child = new Container();
	const release = await startToolSession(handlers, parent);
	const config = configs().views.get(parent);
	assert.ok(config);
	let seen;
	child.addChild({ render() { seen = configs().scope.getStore()?.config; return ["child"]; }, invalidate() {} });
	parent.addChild({ render: width => child.render(width), invalidate() {} });
	parent.render(100);
	assert.equal(seen, config);
	assert.equal(configs().scope.getStore(), undefined);
	await release();
});

test("a detached group renders from its tool UI but only mounted groups receive commands", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const manager = {};
	const view = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const release = await startToolSession(handlers, view, manager);
	configs().views.get(view)!.values.toolBackground = "outlines";
	const chat = new Container();
	for (const id of ["a", "b"]) {
		const row = new ToolExecutionComponent("read", id, { path: id }, {}, rowRenderers("read"), view as any, agentDir);
		row.setArgsComplete();
		row.updateResult({ content: [{ type: "text", text: id }] }, false);
		chat.addChild(row);
	}
	assert.equal(chat.children.length, 1);
	const group = chat.children[0] as any;
	group.render(100);
	assert.equal(group.cache.mode, "outlines");
	await commands.get("cc-tools").handler("group off", { ...ctx, sessionManager: manager });
	assert.equal(chat.children.length, 1);
	view.addChild(chat);
	await commands.get("cc-tools").handler("group off", { ...ctx, sessionManager: manager });
	assert.equal(chat.children.length, 2);
	await release();
});

function connectorColors(themeName: string): Array<{ r: number; g: number; b: number }> {
	themes.setTheme(themeName, false);
	const chat = new Container();
	for (const [name, args, text] of [["grep", { pattern: "foo" }, "a.ts:1: foo"], ["read", { path: "b.ts" }, "line1"]] as const) {
		const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, rowRenderers(name), { requestRender() {} } as any, agentDir) as any;
		row.setArgsComplete();
		row.updateResult({ content: [{ type: "text", text }], isError: false }, false);
		chat.addChild(row);
	}
	(chat.children[0] as any).setExpanded?.(true);
	const out = chat.render(100).join("\n");
	return [...out.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m[├└]/g)].map((m) => ({ r: +m[1], g: +m[2], b: +m[3] }));
}

test("branch connectors follow the host's terminal colors", () => {
	for (const name of ["dark", "light"]) {
		const colors = connectorColors(name);
		const defaults = terminalDefaultColors(themes.theme);
		assert.ok(defaults && colors.length > 0);
		for (const c of colors) {
			const ratio = contrastRatio(c, defaults.background);
			assert.ok(Math.abs(ratio - 2) < 0.05, `${name}: expected 2:1, got ${ratio}`);
		}
	}
});

test("a running bash command does not repeat its script under the row by default", async () => {
	const stop = await startToolSession(handlers, ui);
	try {
		themes.setTheme("dark", false);
		const command = "for f in *.py; do\n  echo $f\ndone";
		const row = new ToolExecutionComponent("bash", "bash-default", { command }, { showImages: false }, rowRenderers("bash"), ui as any, agentDir) as any;
		row.setArgsComplete();
		row.markExecutionStarted();
		const lines = row.render(100).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).filter((line: string) => line.trim());
		assert.equal(lines.length, 1, `only the header: ${JSON.stringify(lines)}`);
		assert.match(lines[0], /Bash for f in \*\.py; do/);
	} finally {
		await stop();
	}
});

test("a running command shows no output lines under its row by default", async () => {
	const stop = await startToolSession(handlers, ui);
	try {
		themes.setTheme("dark", false);
		const row = new ToolExecutionComponent("bash", "bash-live", { command: "make" }, { showImages: false }, rowRenderers("bash"), ui as any, agentDir) as any;
		row.setArgsComplete();
		row.markExecutionStarted();
		row.updateResult({ content: [{ type: "text", text: "compiling a.c\ncompiling b.c\nlinking" }], isError: false }, true);
		const lines = row.render(100).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).filter((line: string) => line.trim());
		assert.equal(lines.length, 1, `only the header: ${JSON.stringify(lines)}`);
		assert.match(lines[0], /Bash make/);
		assert.ok(!lines.some((line: string) => line.includes("linking")));
	} finally {
		await stop();
	}
});
