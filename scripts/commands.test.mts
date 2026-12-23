import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { CombinedAutocompleteProvider, Editor } from "@earendil-works/pi-tui";

import { hostApi } from "./host-api.mjs";

register("./ts-resolve-loader.mjs", import.meta.url);

(await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).initTheme("dark", false);
const commands = new Map<string, any>();
(await import("../extensions/index.ts")).default({ ...hostApi, registerCommand: (name: string, command: any) => commands.set(name, command), registerShortcut() {}, registerTool() {}, on() {} } as any);
const settings = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");

/** What a command says, and what it saves. */
async function run(line: string, hasUI = true): Promise<[said: string, saved: any]> {
	const [, name, args] = /^\/(\S+) ?([^]*)$/.exec(line)!, said: string[] = [];
	rmSync(settings, { force: true });
	await commands.get(name).handler(args, { hasUI, ui: { notify: (text: string) => said.push(text) } });
	let saved = {};
	try { saved = JSON.parse(readFileSync(settings, "utf8")); } catch { /* nothing saved */ }
	return [said.join("\n"), saved];
}

test("what each command saves and says", async () => {
	const cases: Array<[line: string, saved: any, said: RegExp]> = [
		["/cc-tools status", {}, /Tool style: [^]*Bash labels: /],
		["/cc-tools", {}, /Tool style: /],
		["/cc-tools   OUTLINES  ", { toolBackground: "outlines" }, /./],
		["/cc-tools group off", { groupToolCalls: false }, /./],
		["/cc-tools group", { groupToolCalls: true }, /./],
		["/cc-tools group status", {}, /Tool grouping: on/],
		["/cc-tools group maybe", {}, /Usage: \/cc-tools group on\|off\|toggle\|status/],
		["/cc-tools extra on", { extraToolOutputExpanded: true }, /./],
		["/cc-tools detail off", { extraToolOutputExpanded: false }, /./],
		["/cc-tools live on", { liveToolPreview: true }, /./],
		["/cc-tools thinking latest", { thinkingMode: "latest" }, /./],
		["/cc-tools thinking preview 5", { thinkingFoldPreviewLines: 5 }, /./],
		["/cc-tools thinking preview 21", {}, /Usage: \/cc-tools thinking preview <1-20>/],
		["/cc-tools nothing", {}, /Unknown option "nothing"/],
		["/cc-tools diff", {}, /needs pi's own terminal/],
		["/cc-theme off", { themeAdaptive: false }, /./],
		["/cc-theme terminal", {}, /Terminal colors: /],
		["/cc-theme terminal maybe", {}, /Usage: \/cc-theme terminal/],
		["/cc-theme maybe", {}, /Unknown option "maybe"/],
		["/cc-spinner VERB mdLink", { spinnerVerbColor: "mdLink" }, /Spinner verb → mdLink/],
		["/cc-spinner verb", {}, /Missing color key/],
		["/cc-spinner accent", {}, /Usage: \/cc-spinner/],
	];
	for (const [line, saved, said] of cases) {
		const result = await run(line);
		assert.deepEqual(result[1], saved, line);
		assert.match(result[0], said, line);
	}
	assert.deepEqual(await run("/cc-tools group off", false), ["", { groupToolCalls: false }]);
});

test("a command typed key by key, with its completions open, keeps every word", async () => {
	const provider = new CombinedAutocompleteProvider([...commands].map(([name, command]) => ({ name, ...command })), process.cwd());
	/** What Enter sends, or else leaves in the editor. */
	const enter = async (typed: string) => {
		const color = (text: string) => text, sent: string[] = [];
		const editor = new Editor({ terminal: { rows: 40, columns: 100 }, requestRender() {} } as any, { borderColor: color, selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color } });
		editor.setAutocompleteProvider(provider);
		editor.onSubmit = (text) => { sent.push(text); };
		for (const key of [...typed, "\r"]) {
			editor.handleInput(key);
			for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done));
		}
		return { sent: sent[0], left: editor.getText().trimEnd() };
	};
	for (const line of ["/cc-tools thinking preview 5", "/cc-tools thinking preview off"]) assert.deepEqual(await enter(line), { sent: line, left: "" });
	// The first Enter takes the completion.
	for (const [typed, line = typed] of [
		["/cc-tools thinking latest"], ["/cc-tools thinking lat", "/cc-tools thinking latest"], ["/cc-theme terminal off"],
		["/cc-spinner verb accent"], ["/cc-spinner verb borderA", "/cc-spinner verb borderAccent"],
	]) assert.deepEqual(await enter(typed), { sent: undefined, left: line });
	assert.equal((await enter("/cc-spinner verb accent ")).sent, "/cc-spinner verb accent");
});

test("project settings overrides produce a single warning toast and stay quiet when values match", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const sessionManager = {};
	configs().managers.set(sessionManager, {
		values: { groupToolCalls: false, bashIntent: "off", toolBackground: "border", spinnerVerbColor: "borderAccent" },
		trusted: true,
		projectKeys: new Set(["groupToolCalls", "bashIntent", "toolBackground", "spinnerVerbColor"]),
		projectValues: { groupToolCalls: false, bashIntent: "off", toolBackground: "border", spinnerVerbColor: "borderAccent" },
	});
	const notices: Array<{ text: string; type?: string }> = [];
	const ctx = { sessionManager, hasUI: true, ui: { notify: (text: string, type?: string) => notices.push({ text, type }) } };
	await commands.get("cc-tools").handler("group on", ctx);
	assert.equal(notices.length, 1, "one combined warning, not two conflicting toasts");
	assert.equal(notices[0].type, "warning");
	assert.match(notices[0].text, /Project settings override/);

	notices.length = 0;
	await commands.get("cc-tools").handler("group off", ctx);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].type, "info", "no warning when saved value matches the project setting");

	notices.length = 0;
	await commands.get("cc-tools").handler("intent off", ctx);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].type, "info", "matching bashIntent does not warn");

	notices.length = 0;
	await commands.get("cc-tools").handler("outlines", ctx);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].type, "info", "border alias equals outlines");

	notices.length = 0;
	await commands.get("cc-spinner").handler("reset", ctx);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].type, "info", "resetting to default borderAccent matches project default");
});
