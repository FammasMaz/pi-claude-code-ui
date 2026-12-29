import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostApi } from "./host-api.mjs";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Pi keeps the entry function of a loaded extension and calls it again for the next session.
test("one loaded module serves two sessions without mixing them up", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "shared-factory-"));
	const { platform } = process, previous = { cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR };
	t.after(() => {
		Object.defineProperty(process, "platform", { value: platform });
		process.chdir(previous.cwd);
		if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
		rmSync(dir, { recursive: true, force: true });
	});
	process.env.PI_CODING_AGENT_DIR = dir;
	const extension = (await import("../extensions/index.ts")).default;
	const { palette } = await import("../extensions/presentation/palette.ts");
	const { getThemeByName } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
	const theme = getThemeByName("dark")!;

	const sessions = [];
	for (const [name, bgAdd] of [["first", "#010203"], ["second", "#040506"]]) {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ bashIntent: "local", terminalTheme: false, diffColors: { bgAdd } }));
		mkdirSync(join(dir, name));
		process.chdir(join(dir, name));
		const handlers = new Map<string, any[]>(), commands = new Map<string, any>();
		let resolve: any;
		extension({
			...hostApi,
			registerCommand: (command: string, options: any) => commands.set(command, options), registerShortcut() {}, getThinkingLevel: () => "off", getAllTools: () => [],
			registerToolRenderer(resolver: any) { resolve = resolver; hostApi.registerToolRenderer(resolver); },
			on(event: string, handler: any) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
		} as any);
		assert.equal(palette().BG_ADD, name === "first" ? "\x1b[48;2;1;2;3m" : "\x1b[48;2;4;5;6m", "drawing without a session follows the settings of the latest start");
		sessions.push({ name, handlers, commands, resolve });
	}
	process.chdir(dir);

	Object.defineProperty(process, "platform", { value: "win32" }); // no local model here
	for (const { name, handlers, resolve } of sessions) {
		const row = resolve("read", () => undefined).renderCall({ path: "SKILL.md" }, theme, { state: {} });
		assert.match(row.render(80).join("\n"), new RegExp(name), "a path without a session starts where that session did");
		const notices: string[] = [];
		const ctx = { mode: "rpc", hasUI: true, sessionManager: {}, isProjectTrusted: () => false, ui: { notify: (text: string) => notices.push(text) } };
		for (const event of ["session_start", "session_start", "session_shutdown"]) {
			for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
		}
		assert.equal(notices.filter((text) => text.startsWith("Bash labels:")).length, 1, `${name} is told that its labels are off`);
	}

	const { SessionRuntime } = await import("../extensions/session/runtime.ts");
	const running = [];
	for (const { handlers, commands } of sessions) {
		const tui = { terminal: {}, requestRender() {} };
		const ui = { notify() {}, getEditorComponent: () => () => ({ render: () => [] }), setEditorComponent: (factory: any) => factory(tui, {}, {}) };
		const ctx = { mode: "tui", hasUI: true, sessionManager: {}, isProjectTrusted: () => false, ui };
		const fire = async (event: string) => { for (const handler of handlers.get(event) ?? []) await handler({}, ctx); };
		await fire("session_start");
		t.after(() => fire("session_shutdown"));
		running.push({ ctx, commands });
	}
	const stop = t.mock.method(SessionRuntime.prototype, "stopFocus");
	for (const { ctx, commands } of running) {
		stop.mock.resetCalls();
		await commands.get("cc-theme").handler("terminal off", ctx);
		assert.deepEqual(stop.mock.calls.map((call) => (call.this as any).ctx === ctx), [true], "a command reaches the session it was typed in");
	}
});
