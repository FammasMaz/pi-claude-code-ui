import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "settings-panel-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const settingsPath = join(agentDir, "settings.json");
writeFileSync(settingsPath, JSON.stringify({ terminalTheme: false, thinkingFoldPreviewLines: 7 }));

const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const commands = new Map<string, any>();
(await import("../extensions/index.ts")).default({
	registerTool() {}, registerCommand: (name: string, spec: any) => commands.set(name, spec), registerShortcut() {}, on() {},
	getThinkingLevel: () => "high", getAllTools: () => [],
} as any);

test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const saved = () => JSON.parse(readFileSync(settingsPath, "utf8"));
const DOWN = "\x1b[B";

function context(mode: string) {
	const state: any = { notices: [], closed: false };
	state.ctx = {
		mode, hasUI: true,
		ui: {
			theme: (globalThis as any)[Symbol.for("@earendil-works/pi-coding-agent:theme")],
			notify: (text: string, type: string) => state.notices.push([type, text]),
			setToolsExpanded() {}, getToolsExpanded: () => false, requestRender() {},
			custom(factory: any) {
				state.panel = factory({ requestRender() {} }, { fg: (_: string, text: string) => text, bold: (text: string) => text }, {}, () => { state.closed = true; });
				return Promise.resolve();
			},
		},
	};
	return state;
}

test("/cc-tools opens a panel whose rows change and save settings", async () => {
	const state = context("tui");
	await commands.get("cc-tools").handler("", state.ctx);
	const screen = () => state.panel.render(100).map(plain).join("\n");
	const value = (label: string) => new RegExp(`${label}\\s{2,}(\\S+)`).exec(screen())?.[1];
	const press = async (key: string) => { state.panel.handleInput(key); await new Promise((done) => setTimeout(done, 5)); };

	assert.equal(value("Tool style"), "transparent");
	assert.equal(value("Thinking preview"), "7", "a value set by hand is kept");
	await press("\r");
	assert.equal(value("Tool style"), saved().toolBackground);
	await press(DOWN);
	const grouped = value("Group tool calls");
	await press("\r");
	assert.notEqual(value("Group tool calls"), grouped);
	assert.equal(saved().groupToolCalls, value("Group tool calls") === "on");
	await press(DOWN);
	await press("\r");
	assert.equal(value("Thinking"), saved().thinkingMode);
	for (let i = 0; i < 3; i++) await press(DOWN);
	await press("\r");
	assert.equal(saved().liveToolPreview, true);
	assert.equal(value("Live output"), "on");
	assert.deepEqual(state.notices, [], "the panel shows changes itself");
	await press("\x1b");
	assert.equal(state.closed, true);
});

test("outside the terminal UI /cc-tools still prints the settings", async () => {
	const state = context("rpc");
	await commands.get("cc-tools").handler("", state.ctx);
	assert.equal(state.panel, undefined);
	assert.match(state.notices[0][1], /Thinking/);
});
