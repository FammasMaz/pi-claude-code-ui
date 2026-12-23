import { hostApi, mergedTool, rowRenderers, startToolSession } from "./host-api.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// bashIntent "local": labels come from a helper process on this machine (Apple's on-device model
// in real use; a stand-in script here), and nothing the model sees changes.
const agentDir = mkdtempSync(join(tmpdir(), "bash-intent-local-agent-"));
const cwd = mkdtempSync(join(tmpdir(), "bash-intent-local-cwd-"));
const cacheDir = mkdtempSync(join(tmpdir(), "bash-intent-local-cache-"));
const helperDir = mkdtempSync(join(tmpdir(), "bash-intent-local-helper-"));
const requestLog = join(helperDir, "requests.log");
const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, cwd: process.cwd() };

// Same protocol as the Swift helper: {"ready":true}, then one {"id","summary"} per request.
const helper = join(helperDir, "fake-helper.mjs");
writeFileSync(helper, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.env.FAKE_INTENT_UNAVAILABLE) {
	process.stdout.write(JSON.stringify({ unavailable: "appleIntelligenceNotEnabled" }) + "\\n");
	process.exit(0);
}
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const request = JSON.parse(line);
	appendFileSync(${JSON.stringify(requestLog)}, request.command + "\\n");
	const summary = request.command.startsWith("echo") ? '"Print a greeting."' : "Run the \\u001b[31mtest\\u001b[0m suite";
	setTimeout(() => process.stdout.write(JSON.stringify({ id: request.id, summary }) + "\\n"), 20);
});
`);
chmodSync(helper, 0o755);

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_CC_UI_CACHE_DIR = cacheDir;
process.env.PI_CC_UI_INTENT_HELPER = helper;
process.chdir(cwd);
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ bashIntent: "local", terminalTheme: false }));

const commands = new Map<string, any>();
const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
(await import("../extensions/index.ts")).default({
	...hostApi,
	registerTool() {},
	registerCommand: (name: string, command: any) => commands.set(name, command),
	registerShortcut() {},
	on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	getThinkingLevel: () => "off",
	getAllTools: () => [],
} as any);
const intent = await import("../extensions/bash-intent.ts");
const { SessionManager, ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");
const requests = () => (existsSync(requestLog) ? readFileSync(requestLog, "utf8").split("\n").filter(Boolean) : []);
const until = async (check: () => boolean, ms = 10_000) => {
	for (const end = Date.now() + ms; Date.now() < end; ) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return check();
};

test.after(() => {
	process.chdir(previous.cwd);
	if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
	delete process.env.PI_CC_UI_CACHE_DIR;
	delete process.env.PI_CC_UI_INTENT_HELPER;
	for (const dir of [agentDir, cwd, cacheDir, helperDir]) rmSync(dir, { recursive: true, force: true });
});

const ui = { terminal: {}, requestRender() {} };
const sessionManager = SessionManager.inMemory(cwd);
const bash = mergedTool("bash");
const endSession = await startToolSession(handlers, ui, sessionManager);
const runBash = (id: string, command: string) => bash.execute(id, { command }, undefined, undefined, { hasUI: true, sessionManager, cwd });

function bashRow(command: string, redraws: { count: number }) {
	const row = new ToolExecutionComponent("bash", `bash-${Math.random()}`, { command }, { showImages: false }, rowRenderers("bash"), ui as any, cwd) as any;
	const invalidate = row.invalidate.bind(row);
	row.invalidate = () => {
		redraws.count++;
		invalidate();
	};
	row.setArgsComplete();
	return row;
}
const header = (row: any) => plain(row.render(100).find((line: string) => plain(line).includes("Bash")) ?? "").trim();

test("settings: true still means model; unset and unknown fall back to the model default; only explicit off turns labels off", () => {
	assert.equal(intent.normalizeBashIntentMode(true), "model");
	assert.equal(intent.normalizeBashIntentMode("model"), "model");
	assert.equal(intent.normalizeBashIntentMode("local"), "local");
	assert.equal(intent.normalizeBashIntentMode(false), "off");
	assert.equal(intent.normalizeBashIntentMode("off"), "off");
	assert.equal(intent.normalizeBashIntentMode(undefined), "model");
	assert.equal(intent.normalizeBashIntentMode("apple"), "model");
	assert.equal(intent.normalizeBashIntentMode(undefined, "off"), "off");
});

test("labels lose quotes, control codes and a final period, and stay short", () => {
	assert.equal(intent.cleanIntentLabel('"Print a greeting."'), "Print a greeting");
	assert.equal(intent.cleanIntentLabel("Run the \x1b[31mtest\x1b[0m\nsuite"), "Run the test suite");
	assert.equal([...intent.cleanIntentLabel("word ".repeat(40))].length, 96);
	assert.equal(intent.cleanIntentLabel(42), "");
});

test("local mode leaves the bash tool exactly as stock", () => {
	assert.equal(bash.parameters.properties.displaySummary, undefined, "no extra argument for the model");
	assert.doesNotMatch(JSON.stringify(bash.promptGuidelines ?? []), /displaySummary/, "no extra instruction for the model");
});

test("a command that runs gets a label from the helper; the model's arguments are untouched", async () => {
	const params = { command: "echo hi" };
	const redraws = { count: 0 };
	const row = bashRow(params.command, redraws);
	row.markExecutionStarted();
	assert.match(header(row), /^● Bash echo hi\b/, "the command shows until the label arrives");
	const result = await bash.execute("call-1", params, undefined, undefined, { sessionManager, cwd });
	assert.equal(result.content[0].text.trim(), "hi", "the command ran normally");
	assert.deepEqual(params, { command: "echo hi" }, "arguments not modified");
	assert.ok(await until(() => redraws.count > 0 && header(row).includes("Print a greeting")), "the row is redrawn when the label arrives");
	row.updateResult(result, false);
	assert.match(header(row), /^● Bash Print a greeting\b/, "then the label takes its place");
	assert.deepEqual(requests(), ["echo hi"]);
});

test("labels are cached: the same command again, and rows that are only redrawn, ask for nothing", async () => {
	await runBash("call-2", "echo hi");
	const resumed = bashRow("npm test", { count: 0 });
	resumed.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
	assert.ok(header(resumed).startsWith("● Bash npm test"), `a redrawn row with no label keeps its command: ${header(resumed)}`);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(requests(), ["echo hi"], "no new requests");
});

test("control codes in a label never reach the terminal", async () => {
	const redraws = { count: 0 };
	const row = bashRow("npm test", redraws);
	row.markExecutionStarted();
	header(row);
	await runBash("call-3", "npm test").catch(() => undefined);
	assert.ok(await until(() => redraws.count > 0 && header(row).includes("Run the test suite")));
	const line = row.render(100).find((l: string) => plain(l).includes("Bash")) ?? "";
	assert.match(plain(line), /Bash Run the test suite/);
	assert.ok(!line.includes("\x1b[31m"), "the helper's color codes are stripped");
});

test("closing the session writes the labels to a private cache without the commands", async () => {
	await endSession();
	const file = join(cacheDir, "bash-intents.json");
	const cached = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(Object.values(cached.labels).sort(), ["Print a greeting", "Run the test suite"]);
	assert.ok(!JSON.stringify(cached).includes("echo hi"), "the cache stores a hash, not the command");
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("helper warnings reach the session they belong to, and only while it is live", async () => {
	const bad = join(helperDir, "crash.mjs");
	writeFileSync(bad, `#!/usr/bin/env node\nsetTimeout(() => process.exit(3), 300);\n`);
	chmodSync(bad, 0o755);
	const open = async (hasUI = true) => {
		const notes: string[] = [];
		const ctx = { mode: hasUI ? "rpc" : "print", hasUI, sessionManager: SessionManager.inMemory(cwd), isProjectTrusted: () => false, cwd,
			ui: { notify: (message: string) => notes.push(message) } };
		for (const handler of handlers.get("session_start")!) await handler({}, ctx);
		notes.length = 0;
		return { notes, run: (command: string) => bash.execute(command, { command }, undefined, undefined, ctx),
			end: async () => { for (const handler of handlers.get("session_shutdown")!) await handler({}, ctx); } };
	};
	process.env.PI_CC_UI_INTENT_HELPER = bad;
	try {
		const broken = await open(), closed = await open(), headless = await open(false), idle = await open();
		for (const client of [broken, closed, headless]) await client.run("true 1");
		await closed.end();
		for (let i = 2; !broken.notes.length && i < 100; i++) {
			await new Promise(resolve => setTimeout(resolve, 100));
			await broken.run(`true ${i}`);
		}
		assert.match(broken.notes[0], /the helper stopped \(exit 3\)/);
		await broken.run("true again");
		await new Promise(resolve => setTimeout(resolve, 700));
		assert.equal(broken.notes.length, 1);
		assert.deepEqual([closed.notes, headless.notes, idle.notes], [[], [], []]);
		for (const client of [broken, headless, idle]) await client.end();
	} finally {
		process.env.PI_CC_UI_INTENT_HELPER = helper;
	}
});

test("one session's helper, rows and lifetime are its own", async () => {
	const slow = join(helperDir, "slow.mjs");
	const pids = join(helperDir, "pids");
	writeFileSync(slow, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
process.stdout.write('{"ready":true}\\n');
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, command } = JSON.parse(line);
	setTimeout(() => process.stdout.write(JSON.stringify({ id, summary: "Label " + command }) + "\\n"), 400);
});
`);
	chmodSync(slow, 0o755);
	const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
	const started = () => existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean) : [];
	process.env.PI_CC_UI_INTENT_HELPER = slow;
	const none = () => assert.fail("no problem expected");
	const a = new intent.LocalIntents(none), b = new intent.LocalIntents(none);
	const drawn: string[] = [];
	try {
		a.watch("same", () => drawn.push("a"));
		b.watch("same", () => drawn.push("b"));
		a.request("same");
		assert.ok(await until(() => started().length === 1));
		b.request("same");
		assert.ok(await until(() => started().length === 2));
		b.close();
		assert.ok(await until(() => !alive(started()[1])), "closing stops the helper");
		assert.ok(await until(() => drawn.length > 0));
		assert.deepEqual(drawn, ["a"], "a late label must not redraw a closed session");
		assert.equal(intent.localIntentFor("same"), "Label same");
		assert.ok(alive(started()[0]));
		b.request("after close");
		b.watch("after close", () => drawn.push("b"));

		// A helper killed from outside is started again by the next command.
		process.kill(Number(started()[0]));
		assert.ok(await until(() => !alive(started()[0])));
		await new Promise(resolve => setTimeout(resolve, 50));
		a.request("next");
		assert.ok(await until(() => intent.localIntentFor("next") === "Label next"));
		assert.equal(started().length, 3);
	} finally {
		a.close();
		b.close();
		process.env.PI_CC_UI_INTENT_HELPER = helper;
	}
	assert.ok(await until(() => started().every(pid => !alive(pid))));
});

test("a helper that cannot start turns labels off without disturbing the command", async () => {
	process.env.PI_CC_UI_INTENT_HELPER = join(helperDir, "missing");
	const notes: string[] = [];
	const session = new intent.LocalIntents((message) => notes.push(message));
	try {
		session.request("echo missing");
		assert.ok(await until(() => notes.length > 0));
		assert.match(notes[0], /the helper failed .*ENOENT/);
		const { ChildProcess } = await import("node:child_process") as any;
		const { spawn } = ChildProcess.prototype;
		const broken = new intent.LocalIntents((message) => notes.push(message));
		ChildProcess.prototype.spawn = function () { return -24; }; // EMFILE: no pipes, no exit event
		try {
			broken.request("echo handles");
			assert.ok(await until(() => notes.length > 1));
		} finally {
			ChildProcess.prototype.spawn = spawn;
		}
		assert.match(notes[1], /the helper did not start/);
	} finally {
		process.env.PI_CC_UI_INTENT_HELPER = helper;
	}
});

test("the same command starts the helper again after it died before getting ready", async () => {
	const flaky = join(helperDir, "flaky.sh");
	const died = join(helperDir, "died");
	writeFileSync(flaky, `#!/bin/sh\n[ -e ${JSON.stringify(died)} ] || { touch ${JSON.stringify(died)}; exit 1; }\nexec ${JSON.stringify(helper)}\n`);
	chmodSync(flaky, 0o755);
	process.env.PI_CC_UI_INTENT_HELPER = flaky;
	const session = new intent.LocalIntents(() => assert.fail("one crash is not a problem yet"));
	try {
		session.request("echo again");
		assert.ok(await until(() => existsSync(died) && !(session as any).child));
		session.request("echo again");
		assert.ok(await until(() => intent.localIntentFor("echo again") !== undefined));
	} finally {
		session.close();
		process.env.PI_CC_UI_INTENT_HELPER = helper;
	}
});

test("an idle helper exits and the next command starts another", async () => {
	const session = new intent.LocalIntents(() => assert.fail("no problem expected"));
	mock.timers.enable({ apis: ["setTimeout"] });
	const labelled = async (command: string) => {
		for (const end = Date.now() + 10_000; intent.localIntentFor(command) === undefined && Date.now() < end; ) {
			await new Promise(resolve => setImmediate(resolve));
		}
		assert.ok(intent.localIntentFor(command));
		return (session as any).child;
	};
	try {
		session.request("echo idle one");
		const first = await labelled("echo idle one");
		mock.timers.tick(59_000);
		session.request("echo idle two");
		mock.timers.tick(59_000);
		assert.equal(await labelled("echo idle two"), first, "a pending request keeps the helper");
		mock.timers.tick(60_000);
		assert.equal(first.killed, true);
		session.request("echo idle three");
		assert.notEqual(await labelled("echo idle three"), first);
	} finally {
		session.close();
		mock.timers.reset();
	}
});

test("saving keeps labels another pi added meanwhile", async () => {
	const file = join(cacheDir, "bash-intents.json");
	const cached = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ version: 1, labels: { ...cached.labels, elsewhere: "From another pi" } }));
	const session = new intent.LocalIntents(() => {});
	session.request("echo merged");
	assert.ok(await until(() => intent.localIntentFor("echo merged") !== undefined));
	session.close();
	const labels = JSON.parse(readFileSync(file, "utf8")).labels;
	assert.equal(labels.elsewhere, "From another pi");
	assert.equal(Object.keys(labels).length, Object.keys(cached.labels).length + 2);
});

test("the helper is built once, privately, and an abandoned build leaves nothing behind", { skip: process.platform === "win32" }, async () => {
	const bin = mkdtempSync(join(tmpdir(), "bash-intent-local-bin-"));
	const cache = mkdtempSync(join(tmpdir(), "bash-intent-local-build-"));
	// Stands in for the compiler: the last argument is the output path.
	const started = join(bin, "started"), go = join(bin, "go");
	writeFileSync(join(bin, "xcrun"), `#!/bin/sh\necho >> ${JSON.stringify(started)}\nwhile [ ! -e ${JSON.stringify(go)} ]; do sleep 0.05; done\nfor out; do :; done\ncp ${JSON.stringify(helper)} "$out"\n`);
	chmodSync(join(bin, "xcrun"), 0o755);
	const path = process.env.PATH;
	Object.assign(process.env, { PATH: `${bin}:${path}`, PI_CC_UI_CACHE_DIR: cache });
	delete process.env.PI_CC_UI_INTENT_HELPER;
	const problems: string[] = [];
	const create = () => new intent.LocalIntents((message) => problems.push(message));
	const a = create(), b = create(), abandoned = create();
	try {
		for (const session of [a, b, abandoned]) session.request("echo built");
		assert.ok(await until(() => existsSync(started) && readFileSync(started, "utf8").length === 3));
		abandoned.close();
		writeFileSync(go, "");
		assert.ok(await until(() => intent.localIntentFor("echo built") !== undefined));
		assert.ok(await until(() => readdirSync(cache).filter(name => name.startsWith("build-")).length === 0));
		assert.equal(readdirSync(cache).filter(name => /^bash-intent-helper-\w+$/.test(name)).length, 1);
		assert.deepEqual(problems, []);
		chmodSync(cache, 0o777);
		const shared = create();
		shared.request("echo shared");
		assert.ok(await until(() => problems.length > 0));
		assert.match(problems[0], /writable by other users.*chmod go-w/);
		assert.doesNotMatch(problems[0], /Xcode/);
	} finally {
		a.close();
		b.close();
		Object.assign(process.env, { PATH: path, PI_CC_UI_CACHE_DIR: cacheDir, PI_CC_UI_INTENT_HELPER: helper });
		for (const dir of [bin, cache]) rmSync(dir, { recursive: true, force: true });
	}
});

test("/cc-tools intent saves the mode and says when it applies", async () => {
	const notes: Array<{ message: string; type?: string }> = [];
	const ctx = { hasUI: true, ui: { notify: (message: string, type?: string) => notes.push({ message, type }) } };
	const run = (args: string) => commands.get("cc-tools").handler(args, ctx);
	await run("intent model");
	assert.equal(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).bashIntent, "model");
	assert.match(notes.at(-1)!.message, /Bash labels → model\. Applies after \/reload or on the next start\./);
	await run("intent status");
	assert.match(notes.at(-1)!.message, /Bash labels: local .*Saved: model, applies after \/reload/);
	await run("intent local");
	assert.match(notes.at(-1)!.message, /already active/);
	await run("intent sometimes");
	assert.equal(notes.at(-1)!.type, "error");
	const completions = commands.get("cc-tools").getArgumentCompletions("intent ").map((c: any) => c.label);
	assert.deepEqual(completions, ["off", "model", "local", "status"]);
});

test("when Apple's model is unavailable, labels turn off with one notice", async () => {
	const notices: string[] = [];
	process.env.FAKE_INTENT_UNAVAILABLE = "1";
	try {
		const session = new intent.LocalIntents((message) => notices.push(message));
		session.request("ls -la");
		session.request("pwd");
		assert.ok(await until(() => notices.length > 0));
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(notices.length, 1);
		assert.match(notices[0], /Apple's on-device model is not available \(appleIntelligenceNotEnabled\)/);
		session.request("whoami");
		assert.ok(!requests().includes("whoami"), "no more requests this session");
	} finally {
		delete process.env.FAKE_INTENT_UNAVAILABLE;
	}
});
