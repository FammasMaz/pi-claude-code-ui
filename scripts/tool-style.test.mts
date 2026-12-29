import { hostApi, mergedTool, rowRenderers, startToolSession } from "./host-api.mjs";
import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Row layout and wording: grouped rows read as one sentence, every row starts in the
// same column, prompts are one ❯ line, bash file edits show as edits, and
// pi-subagents' rows, notices and widget use the tool-row markers.
process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "tool-style-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
// bashCommandPreviewLines is off by default (see theme-defaults.test.mts); on here to check its colors.
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, bashCommandPreviewLines: 8 }));
const cwd = mkdtempSync(join(tmpdir(), "tool-style-cwd-"));
const previousCwd = process.cwd();
process.chdir(cwd);

const { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent, CustomMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { Container, Text, getCapabilities, setCapabilityOverrides, visibleWidth } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themes.initTheme("dark", false);
const ansi = await import("../extensions/presentation/ansi.ts");
const { parseDiff } = await import("../extensions/diff/lines.ts");
const { stripMarks } = ansi;
const { formatSubagentNotification, renderSubagentNotificationLines } = await import("../extensions/presentation/agents.ts");

const tools = new Map<string, any>();
const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
const fakePi = {
	...hostApi,
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerCommand() {},
	registerShortcut() {},
	on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	getThinkingLevel: () => "off",
	getAllTools: () => [...tools.values()],
};
(await import("../extensions/index.ts")).default(fakePi as any);

test.after(() => {
	process.chdir(previousCwd);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");
const visible = (lines: string[]) => lines.map((line) => plain(line).trimEnd()).filter((line) => line.trim());
const ui = { terminal: {}, requestRender() {} } as any;
test.after(await startToolSession(handlers, ui));

const settle = async (component: any, width = 100): Promise<string[]> => visible(await settled(component, width));

function finishedRow(name: string, args: any, text = "ok", details?: unknown, definition = rowRenderers(name)) {
	const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, definition, ui, cwd) as any;
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text }], details, isError: false }, false);
	return row;
}

test("a group of calls reads as one sentence, with the calls behind ctrl+o", () => {
	const chat = new Container();
	chat.addChild(finishedRow("read", { path: "a.ts" }, "1\n2"));
	chat.addChild(finishedRow("read", { path: "b.ts" }, "1"));
	chat.addChild(finishedRow("bash", { command: "npm test" }, "pass"));
	const [group] = chat.children as any[];
	const lines = visible(group.render(100));
	assert.equal(lines.length, 1, `one row: ${lines.join(" / ")}`);
	assert.match(lines[0], /^ ● Read 2 files, ran 1 shell command\b/);
	group.setExpanded(true);
	const expanded = visible(group.render(100));
	assert.ok(expanded.some((line) => /npm test/.test(line)), `expanded shows each call: ${expanded.join(" / ")}`);
	// Children hang under the sentence's first letter; each child's └ under the child's label.
	const child = expanded.findIndex((line) => /● Read a\.ts/.test(line));
	assert.equal(expanded[child].search(/[├└]/), expanded[0].indexOf("Read"), expanded.join(" / "));
	assert.equal(expanded[child + 1].indexOf("└"), expanded[child].indexOf("Read a.ts"), expanded.join(" / "));
});

test("the count of added lines has its green, whether or not a line was removed", () => {
	const color = (row: any): string | undefined => /(\x1b\[38[\d;]*m)\+1\x1b/.exec(row.render(100).join("\n"))?.[1];
	const edit = (oldText: string, newText: string) => finishedRow("edit", { path: "a.ts", edits: [{ oldText, newText }] });
	const green = color(edit("a", "b")), sed = "cat > a.ts <<'EOF'\nx\nEOF";
	assert.notEqual(green, themes.theme.getFgAnsi("dim"));
	const diff = parseDiff("a\n", "a\nb\n");
	for (const row of [
		edit("a\n", "a\nb\n"),
		finishedRow("write", { path: "a.ts", content: "a\nb\n" }, "ok", { _type: "diff", diff }),
		finishedRow("write", { path: "a.ts", content: "a\n" }, "ok", { _type: "new", lines: 1, filePath: "a.ts" }),
		finishedRow("bash", { command: sed }, "", { fileEdits: [{ path: "a.ts", diff, language: "typescript" }] }),
		finishedRow("apply_patch", { patchText: "*** Begin Patch\n*** Add File: n.ts\n+one\n*** End Patch" }),
	]) assert.equal(color(row), green, row.toolName);
	assert.equal(color(finishedRow("read", { path: "a.ts" }, "+1")), undefined, "not what only looks like one");
});

test("calls in a row draw whatever the model sent for a path, a pattern or a command", () => {
	const calls = [["read", "path"], ["ls", "path"], ["grep", "path"], ["grep", "pattern"], ["find", "pattern"], ["bash", "command"], ["powershell", "command"], ["write", "path"], ["write", "content"], ["edit", "path"], ["read", "offset"], ["read", "limit"], ["mcp", "server"]];
	for (const [name, key] of calls) for (const value of [123, true, ["a"], { toString: 1 }]) for (const expanded of [false, true]) {
		// Pi draws a row itself when its renderer throws.
		const own = rowRenderers(name), args = { path: "a.ts", tool: "t", [key]: value };
		const state = {}, ctx = { args, state, expanded, cwd, argsComplete: true, invalidate() {} };
		assert.ok(own.renderCall(args, themes.theme, ctx).render(100).length > 0, `${name} ${key}`);
		assert.ok(own.renderResult({ content: [] }, { expanded, isPartial: false }, themes.theme, ctx), `${name} ${key}`);
		const chat = new Container();
		for (let i = 0; i < 2; i++) chat.addChild(finishedRow(name, { [key]: value }));
		const [group] = chat.children as any[];
		group.setExpanded(expanded);
		assert.ok(visible(group.render(100)).length > 0, `${name} ${key}`);
	}
	const chat = new Container();
	for (let i = 0; i < 2; i++) chat.addChild(finishedRow("grep", { pattern: 123, path: "src" }));
	assert.match(visible(chat.render(100))[0], /"123" in src/);
});

test("nothing a model, a file or a program wrote gives orders to the terminal", (t) => {
	const evil = "a\x1b]52;c;ZXZpbA==\x07b\x1b[2J\x1b[5;5H\x1b]8;;http://evil/\x07c\x1b]8;;\x1b\\\x9b2J\x07\rd\x1b]8686;lhttp://evil/\x07e\x1b]8686;l\x07";
	const { hyperlinks } = getCapabilities();
	setCapabilityOverrides({ hyperlinks: true });
	t.after(() => setCapabilityOverrides({ hyperlinks }));
	const calls: Array<[string, any]> = [
		["read", { path: evil }], ["grep", { pattern: evil, path: evil }], ["find", { pattern: evil }], ["ls", { path: evil }], ["bash", { command: evil }],
		["write", { path: evil, content: evil }], ["edit", { path: evil, edits: [{ oldText: evil, newText: "x" }] }], ["codemode", { code: evil }],
		["apply_patch", { patchText: `*** Begin Patch\n*** Update File: ${evil}\n@@\n-a\n+${evil}\n*** End Patch` }],
		["web_search", { query: evil }], ["fetch_content", { url: evil }], ["mcp__a__b", { query: evil }], ["Agent", { description: evil }], ["other", { query: evil }], [`other${evil}`, { query: evil }],
	];
	for (const [name, args] of calls) for (const isError of [false, true]) for (const count of [1, 2]) for (const expanded of [false, true]) {
		const chat = new Container();
		for (let i = 0; i < count; i++) {
			const row = finishedRow(name, args);
			row.updateResult({ content: [{ type: "text", text: `${evil}\n\x1b[31mred\x1b[0m\n${evil}` }], isError }, false);
			chat.addChild(row);
		}
		for (const child of chat.children as any[]) child.setExpanded(expanded);
		// Colors, our own marks, which never get to the terminal, and the zones around a row are what may be left.
		const drawn = chat.render(100).join("\n");
		assert.doesNotMatch(drawn, /\x1b\]8;;http:/, `${name}: a link`);
		const left = stripMarks(drawn).replace(/\x1b\[[0-9;:]*m|\x1b\]133;[ABC]\x07|\x1b\]8;;(?:file:[^\x07\x1b]*)?(?:\x07|\x1b\\)/g, "");
		if (name === "bash" && expanded && count === 1) assert.doesNotMatch(left.split("└").at(-1)!, /\[2J|52;c/, "what is left of an order is not output");
		assert.doesNotMatch(left, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/, `${name}, error ${isError}, ${count} calls, expanded ${expanded}`);
	}
});

test("the transcript stays as it was from the end of a session until Pi changes it or the next one starts", async () => {
	const open = async (status?: InstanceType<typeof Text>) => {
		const chat = new Container(), view: any = Object.assign(new Container(), { terminal: {}, requestRender() {} });
		view.addChild(chat);
		const end = await startToolSession(handlers, view, {});
		for (const path of ["a.ts", "b.ts", "c.ts"]) {
			const row = finishedRow(path === "c.ts" ? "write" : "read", { path, content: "1" }, "1");
			row.ui = view;
			chat.addChild(row);
		}
		if (status) chat.addChild(status);
		const drawn = view.render(100).map(stripMarks);
		assert.ok(!drawn.join("").includes("\x1b[48;"), "no panel");
		await end();
		assert.deepEqual(view.render(100), drawn);
		assert.deepEqual(view.render(100), drawn, "every time");
		return { chat, view, drawn };
	};
	const isPis = (lines: string[]) => assert.ok(lines.join("").includes("\x1b[48;"), "Pi draws its panels");
	const wider = await open();
	isPis(wider.view.render(101));
	const added = await open();
	added.chat.addChild(new Text("Memory saved"));
	const told = added.view.render(100);
	assert.deepEqual(told.slice(0, added.drawn.length), added.drawn, "a notice comes below");
	assert.match(plain(told.slice(added.drawn.length).join("\n")), /Memory saved/);
	added.chat.addChild(new UserMessageComponent("go on"));
	isPis(added.view.render(100));
	// Pi writes a status over the one before.
	const status = new Text("Thinking: high"), reused = await open(status);
	status.setText("Memory saved");
	assert.deepEqual(reused.view.render(100).map(plain), reused.drawn.map((line: string) => plain(line).replace("Thinking: high", "Memory saved  ")));
	const wrapped = await open(), held = (wrapped.chat as any).render;
	(wrapped.chat as any).render = (width: number) => [...held(width), "outer"];
	for (let i = 0; i < 2; i++) {
		const lines = wrapped.view.render(101);
		isPis(lines);
		assert.equal(lines.at(-1), "outer", "the wrapper of another extension stays");
	}
	const cleared = await open();
	cleared.chat.clear();
	assert.deepEqual(cleared.view.render(100), []);
	const next = await open(), stop = await startToolSession(handlers, next.view, {});
	(next.chat.children[0] as any).setExpanded(true);
	assert.ok(next.view.render(100).length > next.drawn.length, "rows open again");
	await stop();
});

test("a transcript of prompts stays too, and a row that cannot be drawn does not keep the session", async () => {
	const chat = new Container(), view: any = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	view.addChild(chat);
	const start = () => startToolSession(handlers, view, {});
	let end = await start();
	chat.addChild(new UserMessageComponent("hello"));
	const drawn = view.render(100).map(stripMarks);
	await end();
	assert.deepEqual(view.render(100), drawn);
	end = await start();
	view.render(100);
	chat.addChild({ render() { throw new Error("broken"); }, invalidate() {} });
	await assert.rejects(end(), /broken/);
	chat.children.pop();
	assert.ok(!view.render(100).join("").includes("❯"), "the plugin has let go");
});

test("a notice of an agent has the light of its tool row", () => {
	for (const [status, color] of [["failed", "error"], ["error", "error"], ["aborted", "error"], ["completed", "success"], ["steered", "success"], ["stopped", "dim"]] as const) {
		assert.ok(renderSubagentNotificationLines({ status }, false, 80, themes.theme)[0].includes(`${themes.theme.getFgAnsi(color)}\x1b[1m●`), status);
	}
});

test("a notice of an agent gives no orders to the terminal either", () => {
	const evil = "a\x1b]52;c;ZXZpbA==\x07b\x1b[2J", others = [{ status: evil, description: evil, resultPreview: evil, outputFile: evil, modelName: evil, tokens: evil }];
	const drawn = renderSubagentNotificationLines({ status: "completed", others }, true, 100, themes.theme).join("\n");
	assert.match(plain(drawn), /Agent ab ab/);
	assert.doesNotMatch(drawn, /\]52|\[2J/);
});

test("more rows than a call has room for arguments fit in an open group", () => {
	const chat = new Container();
	for (const text of ["x".repeat(1_500_000), "y"]) chat.addChild(finishedRow("mcp__a__b", {}, text));
	for (const child of chat.children as any[]) child.setExpanded(true);
	assert.ok(chat.render(15).length > 130_000);
});

test("a path is short and leads to its file however it is written", () => {
	const home = process.env.HOME!, target = (path: string) => /l(file:[^\x07]*)/.exec(ansi.linkedPath(cwd, path))?.[1];
	const file = join(cwd, "a b.ts"), address = pathToFileURL(file).href;
	assert.equal(ansi.shortPath(cwd, address), "a b.ts");
	assert.equal(target(address), address);
	assert.equal(target("./@a.ts"), pathToFileURL(join(cwd, "@a.ts")).href);
	for (const path of ["file://host/a.ts", "file:///bad%ZZ", "file:///a%1Bb", "file:///a%0Ab", "file:///a%09b"]) assert.equal(ansi.linkedPath(cwd, path), path);
	assert.equal(ansi.shortPath(cwd, join(home, "a.ts")), "~/a.ts");
	for (const path of [`${home}2/a.ts`, `/other${home}/a.ts`]) assert.equal(ansi.shortPath(cwd, path), path);
	for (const path of ["~/skills/tidy/SKILL.md", pathToFileURL("/skills/tidy/SKILL.md").href]) assert.match(plain(finishedRow("read", { path }).render(80).join("")), /\[skill\] tidy/);
});

test("in a narrow window a title without room beside it goes below", () => {
	const drawn = visible(finishedRow("apply_patch", { patchText: "*** Update File: abcdef.ts" }).render(14)).join("");
	assert.match(drawn.replace(/\s/g, ""), /ApplyPatchabcdef\.ts/);
});

test("a file name is a whole link in its own row, and plain where rows are folded or a line would break it", (t) => {
	const { hyperlinks } = getCapabilities();
	setCapabilityOverrides({ hyperlinks: true });
	t.after(() => setCapabilityOverrides({ hyperlinks }));
	// As written to the terminal, but for colors.
	const written = (component: any) => component.render(100).map((line: string) => stripMarks(line).replace(/\x1b\[[0-9;]*m/g, "").trimEnd()).filter(Boolean);
	const read = (path: string) => finishedRow("read", { path }, "1");
	const link = `\x1b]8;;${pathToFileURL(join(cwd, "a b.ts"))}\x1b\\a b.ts\x1b]8;;\x1b\\`;
	assert.ok(written(read("a b.ts"))[0].startsWith(` ● Read ${link}`));

	const folded = new Container(), running = new Container();
	for (const path of ["a b.ts", "a b.ts"]) folded.addChild(read(path));
	assert.match(written(folded.children[0])[0], /^ ● Read a b\.ts ×2/);
	running.addChild(read("c.ts"));
	const row = new ToolExecutionComponent("read", "running", { path: "a b.ts" }, { showImages: false }, rowRenderers("read"), ui, cwd) as any;
	row.setArgsComplete();
	row.markExecutionStarted();
	running.addChild(row);
	assert.match(written(running.children[0])[1], /^ +\S? *Read a b\.ts$/);

	for (const path of ["a\nb.ts", "@a.ts"]) assert.ok(!written(read(path)).join("").includes("\x1b]8"), path);
});

test("what a command, a file or its name contains is drawn as it is, icons of a terminal font too", () => {
	const text = "\uE000 a \uE001 b \uE0020 c \uE0030 d \uE004e\uE004f\uE004 §1§  · end";
	const { WRAP_MARK, CLIP_MARK, TRAILING_MARK, blockMark, layoutMark, openMark } = ansi;
	assert.equal(stripMarks(`${WRAP_MARK}${CLIP_MARK}${blockMark(12)}${layoutMark(12)}${openMark(12)}${TRAILING_MARK}`), "  · ");
	const drawn = (name: string, args: any, output = "ok") => {
		const row = finishedRow(name, args, output);
		row.setExpanded(true);
		return visible(row.render(200));
	};
	const [title] = drawn("read", { path: `${text}.txt` });
	assert.equal(title, ` ● Read ${text}.txt`);
	assert.deepEqual(drawn("read", { path: "a.txt" }, `${text}\n${text}`).slice(-2), [text, text].map((line) => `     ${line}`));
	const bash = drawn("bash", { command: `echo '${text}'` }, text);
	assert.equal(bash[1], `   ├ echo '${text}'`);
	assert.equal(bash.at(-1), `     ${text}`);
});

test("a tool without its own summary shows its argument, not its name twice", () => {
	const [line] = visible(finishedRow("ctx_reduce", { drop: "3-5" }, "done", undefined, undefined).render(100));
	assert.match(line, /^ ● Ctx Reduce 3-5$/);
});

test("edit rows start in the same column as every other row", async () => {
	writeFileSync(join(cwd, "s.py"), "a = 1\nb = 2\n");
	const edit = new ToolExecutionComponent("edit", "edit-1", { path: "s.py", edits: [{ oldText: "b = 2", newText: "b = 3" }] }, { showImages: false }, rowRenderers("edit"), ui, cwd) as any;
	edit.setArgsComplete();
	const editLines = (await settle(edit)).filter((line) => !/^─+$/.test(line.trim()));
	const readLine = visible(finishedRow("read", { path: "s.py" }, "a = 1").render(100))[0];
	assert.equal(editLines[0].indexOf("●"), readLine.indexOf("●"), `${JSON.stringify(editLines.slice(0, 3))} vs ${JSON.stringify(readLine)}`);
	const branch = editLines.find((line) => /[├└]/.test(line)) ?? "";
	assert.equal(branch.search(/[├└]/), readLine.indexOf("Read"), "connectors hang under the label's first letter");
});

test("a diff tells what was not saved, and when its counts are not the smallest", async () => {
	const diff = { lines: [], added: 3, removed: 2, chars: 9, omitted: 5, approximate: true };
	const write = await settle(finishedRow("write", { path: "a.ts", content: "x" }, "ok", { _type: "diff", diff }));
	assert.deepEqual(write.slice(1), ["   └ +3 -2 (approximate) • 5 changed lines not saved"]);
	const line = { type: "add", oldNum: null, newNum: 1, content: "x" };
	const bash = await settle(finishedRow("bash", { command: "cat > a.ts <<'X'\nx\nX" }, "(no output)", { fileEdits: [{ path: "a.ts", created: true, diff: { lines: [line], added: 2, removed: 0, chars: 3, omitted: 1 } }] }), 200);
	assert.match(bash[1], /\+2 • 1 hunk • new file • 1 changed line not saved$/);

	// Two blocks changing places are too many equal lines to compare exactly.
	const [x, y] = ["x", "y"].map((name) => `${name}\n`.repeat(1100));
	const edit = new ToolExecutionComponent("edit", "edit-approximate", { path: "s.txt", edits: [{ oldText: x + y, newText: y + x }] }, { showImages: false }, rowRenderers("edit"), ui, cwd) as any;
	edit.setArgsComplete();
	assert.match((await settle(edit)).join("\n"), /\+2200 -2200 \(approximate\)/);
});

test("a past prompt is one line marked ❯", async (t) => {
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	t.after(await startToolSession(handlers, root));
	root.addChild(new UserMessageComponent("fix the \x1b[2J\x1b]52;c;eA==\x07failing test"));
	const lines = visible(root.render(60));
	assert.deepEqual(lines.map((line) => line.trimEnd()), [" ❯ fix the failing test"]);
});

test("a bash command that only edits a file is drawn as an edit with its diff", async () => {
	writeFileSync(join(cwd, "stats.py"), "def mean(values):\n    return 0\n");
	const command = "sed -i.bak 's/return 0/return 1/' stats.py";
	const result = await mergedTool("bash").execute("bash-sed", { command });
	assert.equal(readFileSync(join(cwd, "stats.py"), "utf8"), "def mean(values):\n    return 1\n", "the command ran unchanged");
	const [edit] = result.details.fileEdits;
	assert.equal(edit.path, "stats.py");
	assert.equal(edit.diff.added, 1);
	assert.equal(edit.diff.removed, 1);
	const row = new ToolExecutionComponent("bash", "bash-sed", { command }, { showImages: false }, rowRenderers("bash"), ui, cwd) as any;
	row.setArgsComplete();
	row.updateResult(result, false);
	const lines = await settle(row);
	assert.match(lines[0], /^ ● Edit \(sed\) stats\.py/);
	assert.ok(lines.some((line) => /return 1/.test(line)), "shows the changed line");
	// A successful edit that prints "exit code: 1" is still drawn as an edit.
	// In a narrow window the time stays at the end of the header, which takes one row.
	const narrow = new ToolExecutionComponent("bash", "bash-sed-3", { command: command.replace("stats.py", "some/very/long/folder/name/stats.py") }, { showImages: false }, rowRenderers("bash"), ui, cwd) as any;
	narrow.setArgsComplete();
	narrow.updateResult({ ...result, durationMs: 5000 }, false);
	assert.match(visible(narrow.render(40))[0], /^ ● Edit \(sed\) some.*… +5s$/);
	const mentions = new ToolExecutionComponent("bash", "bash-sed-2", { command }, { showImages: false }, rowRenderers("bash"), ui, cwd) as any;
	mentions.setArgsComplete();
	mentions.updateResult({ ...result, content: [{ type: "text", text: "exit code: 1" }] }, false);
	assert.match((await settle(mentions))[0], /^ ● Edit \(sed\) stats\.py/);
	// Never grouped with neighbouring calls.
	const chat = new Container();
	chat.addChild(finishedRow("read", { path: "a.ts" }));
	chat.addChild(row);
	assert.equal(chat.children.length, 2);
});

test("a bash command names the file it changed, not only the first it was given", async () => {
	writeFileSync(join(cwd, "one.txt"), "same\n");
	writeFileSync(join(cwd, "two.txt"), "foo\n");
	const run = async (command: string) => {
		const result = await mergedTool("bash").execute("names", { command });
		return (await settle(finishedRow("bash", { command }, "", result.details))).join("\n");
	};
	assert.match(await run("perl -pi -e 's/foo/bar/' one.txt two.txt"), /Edit \(perl\) one\.txt \(\+1 files\)\n +├ two\.txt\n[^]*\+1 -1/);
	const twice = await run("perl -pi -e 's/bar/baz/' two.txt ./two.txt");
	assert.match(twice, /Edit \(perl\) two\.txt\n/);
	assert.equal(twice.match(/baz/g)?.length, 1);
	const empty = await run("printf '' > none.txt");
	assert.match(empty, /Create \(printf\) none\.txt[^]*└ new file/);
	assert.doesNotMatch(empty, /no changes/);
});

test("pi-subagents' Agent rows, notices and widget use tool-row markers", async (ctx) => {
	const done = visible(finishedRow("Agent", { description: "Check the tests", subagent_type: "Explore" }, "All pass.", {
		status: "completed", toolUses: 2, tokens: "12.3k tokens", durationMs: 5200,
	}, undefined).render(100));
	assert.match(done[0], /^ ● Agent Check the tests \(Explore\)/);
	assert.match(done[1], /^ {3}└ Done · 2 tool uses · 12\.3k tokens · 5\.2s/);

	const notice = new CustomMessageComponent({
		role: "custom", customType: "subagent-notification", display: true, content: "done",
		details: { description: "Check the tests", status: "completed", toolUses: 1, totalTokens: 28500, durationMs: 5000, turnCount: 1, resultPreview: "Both tests pass.\nmore" },
	} as any, () => undefined) as any;
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	ctx.after(await startToolSession(handlers, root));
	root.addChild(notice);
	const noticeLines = visible(notice.render(80));
	assert.ok(noticeLines.includes(" ● Agent Check the tests completed"), noticeLines.join(" / "));
	assert.ok(noticeLines.includes("   ├ 1 tool use · 28.5k tokens · 5s"), noticeLines.join(" / "));
	assert.ok(noticeLines.includes("   └ Both tests pass."));

	assert.ok(formatSubagentNotification(["✓ Look", "⎿ transcript: /tmp/x"], 80).every((line) => line === stripMarks(line)), "marks are only for the text of a row");

	// The live widget, as pi-subagents draws it.
	let factory: any;
	const sessionUi: any = {
		setWidget: (key: string, content: any) => { if (key === "agents") factory = content; },
		notify() {}, getEditorComponent: () => () => ({ render: () => [] }),
		setEditorComponent(factory: any) { factory(widgetUi, {}, {}); }, theme: themes.theme,
	};
	const widgetUi = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	const session = { sessionManager: {}, mode: "tui", hasUI: true, ui: sessionUi, isProjectTrusted: () => false };
	const nativeWidget = sessionUi.setWidget;
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, session);
	const t = themes.theme;
	let frame = "⠹";
	sessionUi.setWidget("agents", () => ({
		render: () => [
			t.fg("accent", "●") + " " + t.fg("accent", "Agents"),
			t.fg("dim", "└─") + ` ${t.fg("accent", frame)} ${t.bold("Agent")}  ${t.fg("muted", "Check")}`,
			"   " + t.fg("dim", "  ⎿  running command…"),
		],
		invalidate() {},
	}));
	const component = factory(widgetUi, t);
	const widget = visible(component.render(80));
	assert.equal(widget[0], " ● Agents");
	assert.equal(widget[1], "   └ ⠹ Agent  Check");
	assert.equal(widget[2], "       running command…");
	// pi-subagents' own spinner passes through, so it keeps animating on its timer.
	frame = "⠼";
	assert.equal(visible(component.render(80))[1], "   └ ⠼ Agent  Check");

	// A failed agent, as pi-subagents draws it: the start of a multi-line error is in the row.
	const error = "All 3 credential(s) exhausted for codex\n\nCredential issues (require attention)".slice(0, 60);
	sessionUi.setWidget("agents", () => ({
		render: () => [
			t.fg("dim", "○") + " " + t.fg("dim", "Agents"),
			t.fg("dim", "└─") + ` ${t.fg("error", "✗")} Explore  ${t.fg("dim", "Spinner test")} ${t.fg("dim", "·")} ${t.fg("dim", "2.9s")}${t.fg("error", ` error: ${error}`)}`,
		],
		invalidate() {},
	}));
	const failedRaw = factory(widgetUi, t).render(120);
	const failed = visible(failedRaw);
	assert.equal(failed.length, 2, JSON.stringify(failed));
	assert.equal(failed[1], "   └ ● Explore  Spinner test · 2.9s error: All 3 credential(s) exhausted for codex Credential issues (");
	assert.ok(failedRaw[1].includes(`${t.getFgAnsi("error")}\x1b[1m●`) || failedRaw[1].includes(`${t.getFgAnsi("error")}●`), JSON.stringify(failedRaw[1]));
	assert.ok(!failedRaw[1].includes("\n"));
	for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, session);
	assert.equal(sessionUi.setWidget, nativeWidget);
	assert.equal(visible(component.render(80))[0], "● Agents");
});

test("the status line under a command is dim, as in pi-polish; errors stay red", () => {
	const dim = themes.theme.getFgAnsi("dim");
	const error = themes.theme.getFgAnsi("error");
	const statusOf = (row: any) => row.render(100).find((line: string) => /[├└]/.test(plain(line))) ?? "";
	const grep = statusOf(finishedRow("grep", { pattern: "foo" }, "a.ts:1: foo\nb.ts:2: foo"));
	assert.ok(grep.includes(`${dim}2 matches`), JSON.stringify(grep));
	const bash = statusOf(finishedRow("bash", { command: "ls" }, "a\nb"));
	assert.ok(bash.includes(`${dim}Done`), JSON.stringify(bash));
	const failed = new ToolExecutionComponent("read", "read-err", { path: "missing.ts" }, { showImages: false }, rowRenderers("read"), ui, cwd) as any;
	failed.setArgsComplete();
	failed.updateResult({ content: [{ type: "text", text: "ENOENT: no such file" }], isError: true }, false);
	const errorLine = statusOf(failed);
	assert.ok(errorLine.includes(error) && !errorLine.includes(`${dim}ENOENT`), JSON.stringify(errorLine));
});

test("no line is wider than the window, also where a color or a link ends inside of an emoji", async (t) => {
	const root = Object.assign(new Container(), { terminal: {}, requestRender() {} });
	t.after(await startToolSession(handlers, root));
	const { hyperlinks } = getCapabilities();
	setCapabilityOverrides({ hyperlinks: true });
	t.after(() => setCapabilityOverrides({ hyperlinks }));
	const views: any[] = [];
	const link = "[✈](https://a.io)\ufe0f";
	for (const text of ["a✈\x1b[31m\ufe0fxx".repeat(40), link.repeat(45), "a".repeat(76) + link]) {
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: text }, { type: "text", text }] };
		const messages = [new UserMessageComponent(text), new AssistantMessageComponent(message as any, false)];
		for (const view of messages) root.addChild(view);
		views.push(...messages);
		for (const name of ["bash", "read", "grep", "write", "web_search", "mcp__a__b", "other"]) for (const count of [1, 2]) {
			const chat = new Container();
			for (let i = 0; i < count; i++) chat.addChild(finishedRow(name, { command: "x", path: "x", pattern: text, content: text, query: text }, `${text}\n${text}`));
			root.addChild(chat);
			views.push(...chat.children);
		}
	}
	for (const view of views) for (const expanded of [false, true]) {
		view.setExpanded?.(expanded);
		for (const width of [4, 8, 23, 80]) for (const line of view.render(width)) assert.ok(visibleWidth(line) <= width, `${view.toolName ?? view.constructor.name} at ${width}: ${JSON.stringify(line)}`);
	}
	const split = "✈\x1b[31m\ufe0f";
	assert.equal(plain(ansi.padToWidth(`abcd${split}xxxxxxxx`, 8)).length, 8);
	assert.equal(ansi.stripBackgroundAnsi("\x1b[1;38;2;40;49;107;48;5;3mx"), "\x1b[1;38;2;40;49;107mx", "the numbers of a color are no codes");
	assert.equal(ansi.stripForegroundAnsi("\x1b[48;2;30;39;97;31mx"), "\x1b[48;2;30;39;97mx");
	// What is cut keeps its colors and marks.
	assert.ok(ansi.clampLineWidth(`${ansi.CLIP_MARK}${split.repeat(9)}`, 8).startsWith(`${ansi.CLIP_MARK}${split}`));
});

test("a row drawn wider than the terminal has the width of the terminal, and nothing cut from its empty end", (t) => {
	const { columns } = process.stdout;
	t.after(() => { process.stdout.columns = columns; });
	process.stdout.columns = 60;
	const row = finishedRow("read", { path: "a.ts" }, "1");
	const lines: string[] = row.render(100);
	assert.deepEqual(visible(lines), [" ● Read a.ts", "   └ 1 line loaded (ctrl+o to toggle)"]);
	assert.ok(lines.every((line) => visibleWidth(line) <= 60));
});

test("a command that printed nothing says so, open or closed", () => {
	const row = finishedRow("bash", { command: "mkdir x" }, "(no output)");
	assert.deepEqual(visible(row.render(100)), [" ● Bash mkdir x", "   └ Done (no output)"]);
	row.setExpanded(true);
	assert.equal(visible(row.render(100)).filter((line) => /no output/.test(line)).length, 1);
	const failed = finishedRow("bash", { command: "false" }, "");
	failed.updateResult({ content: [{ type: "text", text: "(no output)\n\nCommand exited with code 1" }], isError: true }, false);
	assert.deepEqual(visible(failed.render(100)), [" ● Bash false", "   └ Exit 1 (no output)"]);
	// Pi's own note has no line break.
	assert.match(visible(finishedRow("bash", { command: "echo '(no output)'" }, "(no output)\n").render(100))[1], /Done \(1 line\)/);
});

test("calls that say the same tell how many they are in any window", () => {
	const chat = new Container();
	for (const offset of [1, 200]) chat.addChild(finishedRow("read", { path: `src/${"deeply/".repeat(12)}file.ts`, offset }, "1"));
	for (const width of [40, 60, 80, 200]) {
		const [line, ...rest] = chat.children[0].render(width).map(plain);
		assert.deepEqual(rest, []);
		assert.match(line, width < 60 ? / ×2$/ : / ×2 \(ctrl\+o to toggle\)$/, String(width));
		assert.doesNotMatch(line, /\.{4}|offset/);
	}
	// The name of the call matters more than the hint.
	const mixed = new Container();
	for (const isError of [false, true]) {
		const row = finishedRow("mcp__fs__read_file", { path: "a.ts" });
		row.updateResult({ content: [{ type: "text", text: "x" }], isError }, false);
		mixed.addChild(row);
	}
	const at = (width: number) => plain(mixed.children[0].render(width)[0]);
	assert.equal(at(49), " ● MCP fs:read_file a.ts ×2 • 1 done • 1 failed");
	assert.equal(at(68), `${at(49)} (ctrl+o to toggle)`);
});

test("pi's own panel is behind a whole row, and not behind parts of a group", async () => {
	const { configs } = await import("../extensions/session/config.ts");
	const { values } = configs().views.get(ui)! as any;
	values.toolBackground = "default";
	try {
		const lines = [{ type: "ctx", content: "a", oldNum: 1, newNum: 1 }, { type: "add", content: "b", oldNum: null, newNum: 2 }];
		for (const row of [
			finishedRow("bash", { command: "ls" }, "\x1b[31mred\x1b[0;32m plain \x1b[44mblue\x1b[39;49m\nmore"),
			finishedRow("read", { path: "a.ts" }, "\x1b[38;2;40;100;200mx\x1b[m y"),
			finishedRow("write", { path: "a.ts", content: "a\nb" }, "ok", { _type: "diff", diff: { lines, added: 1, removed: 0, chars: 2 } }),
		]) {
			row.setExpanded(true);
			for (const line of (await settled(row, 100)).slice(1)) {
				let on = false;
				for (const [, codes, char] of stripMarks(line).matchAll(/\x1b\[([\d;]*)m|([^\x1b])/g)) {
					if (char !== undefined) assert.ok(on, JSON.stringify(line));
					else if (/^(?:0|0;32|39;49|49|)$/.test(codes)) on = false;
					else if (/^(?:4[0-8]|10[0-7])\b/.test(codes)) on = true;
				}
			}
		}
		const chat = new Container();
		for (const path of ["a.ts", "b.ts"]) chat.addChild(finishedRow("read", { path }, "\x1b[31mx\x1b[0m y"));
		(chat.children[0] as any).setExpanded(true);
		assert.doesNotMatch(chat.render(100).join(""), /\x1b\[48/);
	} finally {
		delete values.toolBackground;
	}
});

test("a failed command shows its exit code, or Failed when it has none", () => {
	const error = themes.theme.getFgAnsi("error");
	const rowOf = (text: string, isError: boolean, expanded = false) => {
		const row = new ToolExecutionComponent("bash", `bash-${Math.random()}`, { command: "x" }, { showImages: false }, rowRenderers("bash"), ui, cwd) as any;
		row.setArgsComplete();
		row.setExpanded(expanded);
		row.updateResult({ content: [{ type: "text", text }], isError }, false);
		return row.render(100) as string[];
	};
	const statusOf = (text: string, isError: boolean) => rowOf(text, isError).find((line: string) => /[├└]/.test(plain(line))) ?? "";
	// pi's non-zero exit: isError, and a last line with the code that is neither counted nor repeated.
	const exited = statusOf("partial\n\nCommand exited with code 127\n", true);
	assert.ok(exited.includes(`${error}Exit 127`) && plain(exited).includes("(1 line)"), JSON.stringify(exited));
	assert.ok(!rowOf("partial\n\nCommand exited with code 127", true, true).some((line) => plain(line).includes("Command exited")));
	// Only the last line counts.
	const nested = statusOf("child exit code: 2\nCommand exited with code 1", true);
	assert.ok(nested.includes(`${error}Exit 1`), JSON.stringify(nested));
	// Blocked, aborted and timed-out calls are errors with no exit code.
	const blocked = statusOf("Plan mode blocks bash commands outside its reviewed inspection policy.", true);
	assert.ok(blocked.includes(`${error}Failed`) && !plain(blocked).includes("Done"), JSON.stringify(blocked));
	const timedOut = statusOf("Command exited with code 2\n\nCommand timed out after 5 seconds", true);
	assert.ok(timedOut.includes(`${error}Failed`), JSON.stringify(timedOut));
	// Output that only mentions an exit code is not a failure.
	const printed = statusOf("exit code: 3", false);
	assert.ok(plain(printed).includes("Done") && !printed.includes(error), JSON.stringify(printed));
});

test("a running command's source keeps its color; only status lines are dim", async () => {
	const accent = themes.theme.getFgAnsi("accent");
	const dim = themes.theme.getFgAnsi("dim");
	const row = new ToolExecutionComponent("bash", "bash-running", { command: "for f in *.py; do\n  echo $f\ndone" }, { showImages: false }, rowRenderers("bash"), ui, cwd) as any;
	row.setArgsComplete();
	row.markExecutionStarted();
	const lines = row.render(100);
	// The command preview under the header (the header's own summary is the first line).
	const source = lines.find((line: string) => /[├└│]/.test(plain(line)) && plain(line).includes("for f in")) ?? "";
	assert.ok(source, `command preview shown: ${JSON.stringify(lines.map(plain))}`);
	assert.ok(source.includes(`${accent}for f in`) && !source.includes(`${dim}for f in`), JSON.stringify(source));
});

test("the ctrl+o hint is in parentheses, and never nested inside another pair", () => {
	const [result] = visible(finishedRow("grep", { pattern: "foo" }, "a.ts:1: foo\nb.ts:2: foo").render(100)).slice(1);
	assert.match(result, /^ {3}└ 2 matches \(ctrl\+o to toggle\)$/, result);

	const chat = new Container();
	chat.addChild(finishedRow("read", { path: "a.ts" }, "1"));
	chat.addChild(finishedRow("bash", { command: "ls" }, "a"));
	const [group] = chat.children as any[];
	const [header] = visible(group.render(100));
	assert.match(header, /^ ● Read 1 file, ran 1 shell command \(ctrl\+o to toggle\)$/, header);
	group.setExpanded(true);
	assert.match(visible(group.render(100))[0], /\(ctrl\+o to collapse • ctrl\+shift\+o more detail\)$/);

	// Text already in parentheses gets the hint inline: "... (N more lines • ctrl+o …)".
	const many = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
	const read = finishedRow("read", { path: "big.ts" }, many);
	read.setExpanded(true);
	const lines = visible(read.render(100));
	const more = lines.find((line) => /more lines/.test(line));
	if (more) {
		assert.match(more, /\.\.\. \(\d+ more lines • ctrl\+o to (toggle|collapse)[^()]*\)$/, more);
		assert.ok(!/\(\(|\)\)/.test(more), more);
	}
});

test("saved historical bash fileEdits still render when the command parser rejects the command text", () => {
	const valid = {
		path: "note.txt",
		created: true,
		diff: { lines: [{ type: "add", oldNum: null, newNum: 1, content: "hello" }], added: 1, removed: 0 },
	};
	const row = finishedRow("bash", { command: "cd sub && echo hello > note.txt # comment" }, "(no output)", { fileEdits: [null, valid] });
	const raw = row.render(100).join("\n");
	const drawn = visible(row.render(100)).join("\n");
	assert.match(drawn, /Create \(shell\) note\.txt/);
	assert.match(drawn, /\+1 • 1 hunk • new file/);
	assert.match(drawn, /hello/);
	assert.doesNotMatch(drawn, /Done \(no output\)/);
	assert.doesNotMatch(raw, /\]8;;file:/, "unparsed cd fallback must not emit a guessed file:// link");
});
