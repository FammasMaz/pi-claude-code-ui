import { hostApi, mergedSession, rowRenderers, startToolSession } from "./host-api.mjs";
import { settled } from "./settled.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Issue #35: a finished edit must keep showing the diff it showed when it was first drawn, at the same line numbers:
// after expanding it, after a resize, and when the session is resumed.
const { SessionManager, ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 120 });

const handlers = new Map<string, any[]>();
const fakePi = { ...hostApi, registerCommand() {}, registerShortcut() {}, on(name: string, callback: any) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); }, getThinkingLevel: () => "off" };
(await import("../extensions/index.ts")).default(fakePi as any);

const cwd = mkdtempSync(join(tmpdir(), "edit-resume-"));
const fakeUi = { terminal: {}, requestRender() {} };
const sessionManager = SessionManager.inMemory(cwd);
const session = mergedSession({ cwd, sessionManager });
test.after(await startToolSession(handlers, fakeUi, sessionManager));
const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `const row${from + i} = ${from + i};`);
const WIDTH = 110;
let calls = 0;

type Edits = Array<{ oldText: string; newText: string }>;

// The full row, colors included, once its diff has finished drawing.
const settle = async (component: any, width = WIDTH): Promise<string> => (await settled(component, width)).join("\n");

function newCall(edits: Edits, lines = rows(0, 120), path = join(cwd, `file${calls}.ts`)) {
	writeFileSync(path, `${lines.join("\n")}\n`);
	const args = { path, edits };
	const id = `call-${calls++}`;
	return { id, args, path, row: () => new ToolExecutionComponent("edit", id, args, { showImages: false }, rowRenderers("edit"), fakeUi as any, cwd) as any };
}

// What Pi does once the model has finished writing its calls: tell the extensions, store the message, then complete the rows.
async function announce(calls: Array<ReturnType<typeof newCall>>, manager = sessionManager) {
	const message = { role: "assistant", stopReason: "toolUse", timestamp: 1, content: calls.map(({ id, args }) => ({ type: "toolCall", id, name: "edit", arguments: args })) };
	for (const handler of handlers.get("message_end") ?? []) await handler({ message }, { sessionManager: manager, cwd });
	manager.appendMessage(message as any);
}

async function run(call: ReturnType<typeof newCall>, live: any) {
	let result: any;
	try {
		result = { ...(await session.getToolDefinition("edit").execute(call.id, call.args, undefined, undefined, { sessionManager, cwd })), isError: false };
	} catch (error) {
		result = { content: [{ type: "text", text: (error as Error).message }], isError: true };
	}
	live.updateResult(result, false);
	// What Pi stores in the session file and hands back on resume.
	return JSON.parse(JSON.stringify({ role: "toolResult", toolCallId: call.id, toolName: "edit", ...result }));
}

async function liveThenResume(edits: Edits, options: { lines?: string[]; expanded?: boolean; legacy?: boolean } = {}) {
	const call = newCall(edits, options.lines);
	const live = call.row();
	await announce([call]);
	live.setArgsComplete();
	await settle(live);
	live.markExecutionStarted();
	const message = await run(call, live);
	// A result saved before this fix has no saved line numbers.
	if (options.legacy) delete message.details?.preview;
	const firstFrame = await settle(live);
	const resume = (expanded = !!options.expanded) => {
		const row = call.row();
		row.setExpanded(expanded);
		row.updateResult(message);
		return row;
	};
	live.setExpanded(!!options.expanded);
	return { call, live, message, firstFrame, resume, liveText: await settle(live), resumedText: await settle(resume()) };
}

test.after(() => rmSync(cwd, { recursive: true, force: true }));

test("a preview cannot supply another session's edit line numbers for the same call ID", async (t) => {
	const other = SessionManager.inMemory(cwd);
	const otherSession = mergedSession({ cwd, sessionManager: other });
	t.after(await startToolSession(handlers, { terminal: {}, requestRender() {} }, other));
	const change = (n: number) => newCall([{ oldText: `const row${n} = ${n};`, newText: "const changed = true;" }]);
	const first = change(10), second = change(60);
	const row = first.row();
	await announce([first]);
	await announce([{ ...second, id: first.id }], other);
	row.setArgsComplete();
	assert.match(strip(await settle(row)), /at line 11/);
	const result = await otherSession.getToolDefinition("edit").execute(first.id, second.args, undefined, undefined, { sessionManager: other, cwd } as any);
	assert.deepEqual(result.details.preview, [{ oldLine: 61, newLine: 61 }]);
	assert.deepEqual((await run(first, row)).details.preview, [{ oldLine: 11, newLine: 11 }]);
});

test("calls that share an ID, and files past the budget of one message, are not located", async () => {
	const { previewEdits } = await import("../extensions/execution/edit-record.ts");
	const edit = session.getToolDefinition("edit");
	const toCall = ({ id, args }: ReturnType<typeof newCall>) => ({ type: "toolCall", name: "edit", id, arguments: args });
	const [first, second, third] = [1, 2, 3].map((n) => toCall(newCall([{ oldText: `const row${n} = ${n};`, newText: "" }])));
	assert.deepEqual([...(await previewEdits([first, { ...second, id: first.id }, third], edit, cwd)).keys()], [third.id]);
	const large = Array.from({ length: 7 }, () => toCall(newCall([{ oldText: "start", newText: "" }], ["start", "x".repeat(900_000)])));
	assert.deepEqual([...(await previewEdits(large, edit, cwd)).keys()], large.slice(0, 5).map(({ id }) => id));
	const wide = Array.from({ length: 7 }, () => toCall(newCall([{ oldText: "start", newText: "" }], ["start", "汉".repeat(300_000)])));
	assert.equal((await previewEdits(wide, edit, cwd)).size, 5, "the budget counts bytes");
	const binary = Array.from({ length: 5 }, () => toCall(newCall([{ oldText: "start", newText: "" }], ["start\0", "x".repeat(900_000)])));
	assert.equal((await previewEdits([...binary, large[0]], edit, cwd)).size, 0, "also those of files that are no text");
	const invalid = ["edit", "write"].map((name) => ({ type: "toolCall", name, id: name, arguments: { path: "file:///bad%ZZ", content: "", edits: [{ oldText: "a", newText: "b" }] } }));
	assert.deepEqual([...(await previewEdits([...invalid, third], edit, cwd)).keys()], [third.id], "a path Pi rejects does not hold up the rest");
	if (process.platform !== "win32") {
		const other = newCall([{ oldText: "const row1 = 1;", newText: "" }], undefined, join(cwd, "a file.ts"));
		const path = join(cwd, "a\u3000file.ts");
		symlinkSync("missing", path);
		assert.equal((await previewEdits([{ ...toCall(other), arguments: { ...other.args, path } }], edit, cwd)).size, 0, "Pi does not look past a dangling link");
	}
});

test("a resumed single edit shows the diff it showed live", async () => {
	const { liveText, resumedText, message } = await liveThenResume([{ oldText: "const row40 = 40;", newText: "const row40 = 4000;\nconst extra = true;" }]);
	assert.match(strip(liveText), /at line 41/);
	assert.match(strip(liveText), /41-.*row40 = 40;/);
	assert.equal(resumedText, liveText);
	// Only line numbers are saved, not another copy of the text.
	assert.deepEqual(message.details.preview, [{ oldLine: 41, newLine: 41 }]);
});

test("a resumed multi-edit keeps every block and its line number", async () => {
	const { liveText, resumedText } = await liveThenResume([
		{ oldText: "const row90 = 90;", newText: "const row90 = 9000;" },
		{ oldText: "const row10 = 10;", newText: "const row10 = 1000;\nconst added = 1;" },
	]);
	assert.match(strip(liveText), /Edit 1\/2.*at line 92/);
	assert.match(strip(liveText), /Edit 2\/2.*at line 11/);
	assert.equal(resumedText, liveText);
});

test("expanding, collapsing and resizing a finished edit keep its line numbers", async () => {
	const { live, firstFrame, resume } = await liveThenResume([{ oldText: "const row40 = 40;", newText: "const row40 = 4000;" }]);
	live.setExpanded(true);
	const expanded = await settle(live);
	assert.match(strip(expanded), /at line 41/);
	assert.equal(await settle(resume(true)), expanded);
	live.setExpanded(false);
	assert.equal(await settle(live), firstFrame);
	const narrow = await settle(live, WIDTH - 20);
	assert.match(strip(narrow), /at line 41/);
	assert.equal(await settle(resume(), WIDTH - 20), narrow);
});

test("a resumed edit does not depend on what the file holds by then", async () => {
	const { call, liveText, resume } = await liveThenResume([{ oldText: "const row40 = 40;", newText: "const row40 = 4000;" }]);
	writeFileSync(call.path, `${"\n".repeat(70)}const row40 = 40;\n`);
	assert.equal(await settle(resume()), liveText);
	rmSync(call.path);
	assert.equal(await settle(resume()), liveText);
});

test("an edit that runs before its row was ever painted still gets its line numbers", async () => {
	const call = newCall([{ oldText: "const row40 = 40;", newText: "const row40 = 4000;" }]);
	const live = call.row();
	await announce([call]);
	live.setArgsComplete();
	live.markExecutionStarted();
	const message = await run(call, live);
	const liveText = await settle(live);
	assert.match(strip(liveText), /at line 41/);
	const resumed = call.row();
	resumed.updateResult(message);
	assert.equal(await settle(resumed), liveText);
});

test("the second edit of a file in one turn ends at the line where it was made, as in any diff", async () => {
	const path = join(cwd, "shared.ts");
	const first = newCall([{ oldText: "const row10 = 10;", newText: "const row10 = 1000;\nconst added1 = 1;\nconst added2 = 2;" }], rows(0, 120), path);
	const second = newCall([{ oldText: "const row80 = 80;", newText: "const row80 = 8000;" }], rows(0, 120), path);
	const lives = [first.row(), second.row()];
	await announce([first, second]);
	for (const live of lives) live.setArgsComplete();
	assert.match(strip(await settle(lives[1])), /at line 81/, "where it is before either has run");
	for (const live of lives) live.markExecutionStarted();
	const messages = await Promise.all([run(first, lives[0]), run(second, lives[1])]);
	const liveTexts = [await settle(lives[0]), await settle(lives[1])];
	assert.match(strip(liveTexts[0]), /at line 11/);
	assert.match(strip(liveTexts[1]), /at line 83/);
	assert.match(strip(liveTexts[1]), /83- │ const row80 = 80;/);
	for (const [i, call] of [first, second].entries()) {
		const resumed = call.row();
		resumed.updateResult(messages[i]);
		assert.equal(await settle(resumed), liveTexts[i]);
	}
});

// Results saved before this fix carry no line numbers; they are worked out from the patch Pi saved with the result.
const legacyCases: Array<[string, Edits, RegExp, string[]?]> = [
	["a single edit", [{ oldText: "const row40 = 40;", newText: "const row40 = 4000;\nconst extra = true;" }], /at line 41/],
	["a multi-edit", [{ oldText: "const row90 = 90;", newText: "const row90 = 9000;" }, { oldText: "const row10 = 10;", newText: "const row10 = 1000;\nconst added = 1;" }], /Edit 1\/2.*at line 92/],
	["an edit starting mid-line", [{ oldText: "row40 = 40", newText: "row40 = 4000" }], /at line 41/],
	["a deletion", [{ oldText: "const row40 = 40;\n", newText: "" }], /at line 41/],
	["oldText reaching past the patch context", [{ oldText: rows(50, 69).join("\n"), newText: rows(50, 69).join("\n").replace("row59 = 59", "row59 = 5900") }], /at line 60/],
	["oldText reaching past the patch context from mid-line", [{ oldText: ["= 58;", ...rows(59, 75)].join("\n"), newText: ["= 58;", ...rows(59, 75)].join("\n").replace("row60 = 60", "row60 = 6000") }], /at line 61/],
	["oldText spanning two separate changes", [{ oldText: rows(40, 70).join("\n"), newText: rows(40, 70).join("\n").replace("row42 = 42", "row42 = 4200").replace("row66 = 66", "row66 = 6600") }], /at line 43/],
	["an append after a long unchanged tail", [{ oldText: rows(108, 120).join("\n"), newText: `${rows(108, 120).join("\n")}\nconst appended = true;` }], /at line 1[12]\d/],
	["oldText that only matches fuzzily", [{ oldText: rows(50, 70).join("\n"), newText: rows(50, 70).join("\n").replace("row60 = 60", "row60 = 6000") }], /at line 60/, [...rows(0, 59), "const row59 = 59;  ", ...rows(60, 120)]],
];
for (const [name, edits, expected, lines] of legacyCases) {
	test(`a result saved before this fix resumes as it was drawn: ${name}`, async () => {
		const { liveText, resumedText, message } = await liveThenResume(edits, { lines, legacy: true });
		assert.equal(message.details.preview, undefined);
		assert.match(strip(liveText), expected);
		assert.equal(resumedText, liveText);
	});
}

test("an edit whose old text matches only roughly shows all that Pi changed", async () => {
	const lines = ["const a = “hi”; // note — dash", "const b = 1;", "foo  "];
	const cases: Array<[string, Edits, RegExp[]]> = [
		["only spaces at the end", [{ oldText: "foo   ", newText: "foo" }], [/3- │ foo/, /3\+ │ foo/]],
		["the rest of its line", [{ oldText: '"hi"', newText: '"bye"' }], [/1- │ const a = “hi”; \/\/ note — dash/, /1\+ │ const a = "bye"; \/\/ note - dash/]],
		["an edit that asks for nothing", [{ oldText: 'const a = "hi";', newText: 'const a = "hi";' }, { oldText: "b = 1", newText: "b = 2" }], [/1- │ const a = “hi”/, /1\+ │ const a = "hi"/, /2\+ │ const b = 2/]],
	];
	for (const [name, edits, expected] of cases) {
		const { liveText, resumedText, message, call } = await liveThenResume(edits, { lines });
		for (const text of expected) assert.match(strip(liveText), text, name);
		assert.equal(message.details.preview?.some(({ oldText }: any) => oldText !== undefined) ?? false, false, name);
		assert.doesNotMatch(strip(liveText), /no changes/, name);
		assert.equal(resumedText, liveText, name);
		// Earlier versions saved the lines, and the text as Pi compares it where that differs from what was asked.
		const changed = edits.filter(({ oldText, newText }) => oldText !== newText), oldLine = name === "only spaces at the end" ? 3 : changed.length === edits.length ? 1 : 2;
		for (const preview of [changed.map(({ oldText }) => ({ oldLine, newLine: oldLine, oldText: oldText.trimEnd() })), changed.map(() => ({ oldLine, newLine: oldLine })), null]) {
			// A stored call may also have the edits as a JSON string.
			for (const args of [call.args, { ...call.args, edits: JSON.stringify(edits) }]) {
				const old = new ToolExecutionComponent("edit", call.id, args, { showImages: false }, rowRenderers("edit"), fakeUi as any, cwd) as any;
				old.updateResult({ ...message, details: { ...message.details, preview } });
				assert.equal(await settle(old), liveText, name);
			}
		}
	}
});

test("the lines found before an earlier edit ran do not outlive it, also at the end of the file and in one line", async () => {
	const cases: Array<[string[], Edits, Edits, RegExp[]]> = [
		[["a", "b"], [{ oldText: "a\n", newText: "" }], [{ oldText: "b\n", newText: "" }], [/at line 1\b/]],
		[["1", "2", "3", "4", "5", "6", "7", "8", "9"], [{ oldText: "5\n6\n", newText: "" }], [{ oldText: "9\n", newText: "" }], [/at line 7\b/]],
		[["foo bar"], [{ oldText: "foo bar", newText: "bar foo" }], [{ oldText: "foo", newText: "a\nb" }, { oldText: "bar", newText: "c" }], [/Edit 1\/2 .*at line 1\b/, /Edit 2\/2 .*at line 1\b/]],
	];
	for (const [i, [lines, one, two, expected]] of cases.entries()) {
		const path = join(cwd, `end${i}.txt`), first = newCall(one, lines, path), second = newCall(two, lines, path), row = second.row();
		await announce([first, second]);
		row.setArgsComplete();
		await run(first, first.row());
		await run(second, row);
		const drawn = strip(await settle(row));
		for (const text of expected) assert.match(drawn, text);
	}
});

test("an edit of what an earlier edit in the same turn wrote has its line", async () => {
	const path = join(cwd, "chain.ts");
	const first = newCall([{ oldText: "const row10 = 10;", newText: "const row10 = 10;\nconst added = 1;" }], rows(0, 20), path);
	const second = newCall([{ oldText: "added = 1", newText: "added = 2" }], rows(0, 20), path);
	const row = second.row();
	await announce([first, second]);
	row.setArgsComplete();
	await run(first, first.row());
	await run(second, row);
	assert.match(strip(await settle(row)), /at line 12/);
});

test("an edit that matches only roughly after an earlier one in the same turn shows all that Pi changed", async () => {
	const path = join(cwd, "rough.ts"), lines = ['hello "foo" １＄.'];
	const first = newCall([{ oldText: '"foo"', newText: "“foo”" }], lines, path), second = newCall([{ oldText: '"foo"', newText: '"bar"' }], lines, path);
	const row = second.row();
	await announce([first, second]);
	row.setArgsComplete();
	await run(first, first.row());
	await run(second, row);
	const drawn = strip(await settle(row));
	assert.match(drawn, /1- │ hello “foo” １＄\./);
	assert.match(drawn, /1\+ │ hello "bar" 1\$\./);
});

test("a call with more to search than there is time for is not located", async () => {
	const { previewEdits } = await import("../extensions/execution/edit-record.ts");
	const call = newCall(Array.from({ length: 200 }, (_, i) => ({ oldText: `const v${i} =`, newText: "" })), ["x".repeat(900_000)]);
	const previewed = async (calls: Array<typeof call>) => (await previewEdits(calls.map(({ id, args }) => ({ type: "toolCall", name: "edit", id, arguments: args })), session.getToolDefinition("edit"), cwd)).size;
	assert.equal(await previewed([call]), 0);
	const smaller = Array.from({ length: 4 }, () => newCall(Array.from({ length: 40 }, (_, i) => ({ oldText: `const v${i} =`, newText: "" })), ["x".repeat(900_000)]));
	assert.equal(await previewed(smaller), 2, "all calls of a message share it");
});

test("a resumed failed edit matches the live row, whatever the file holds by then", async () => {
	const { call, liveText, resumedText, resume } = await liveThenResume([{ oldText: "const missing = 1;", newText: "const found = 1;" }]);
	assert.match(strip(liveText), /const missing = 1;/);
	assert.match(strip(liveText), /Could not find the exact text/);
	assert.equal(resumedText, liveText);
	writeFileSync(call.path, `${"\n".repeat(40)}const missing = 1;\n`);
	assert.equal(await settle(resume()), liveText);
	// Nothing says where it would have gone, not even relative to its own first line.
	const partly = await liveThenResume([{ oldText: "same\nmissing", newText: "same\nfound" }]);
	assert.match(strip(partly.liveText), /same/);
	assert.doesNotMatch(strip(partly.liveText), /at line/);
	assert.equal(partly.resumedText, partly.liveText);
	const { _editView } = partly.live.rendererState;
	partly.live.invalidate();
	assert.equal(partly.live.rendererState._editView, _editView, "a redraw does not compare the texts again");
});

test("a call aborted while streaming stays header-only on resume, as it was live", async () => {
	const call = newCall([{ oldText: "const row40 = 40;", newText: "const row40 = 4000;" }]);
	const aborted = { content: [{ type: "text", text: "Operation aborted" }], isError: true };
	const live = call.row();
	live.updateResult(aborted);
	const resumed = call.row();
	resumed.updateResult(aborted);
	const liveText = await settle(live);
	assert.doesNotMatch(strip(liveText), /row40 = 4000/);
	assert.equal(await settle(resumed), liveText);
});

test("a long edit that an extension put in place of the model's is shown from Pi's patch, not saved twice", async () => {
	const call = newCall([{ oldText: "const row1 = 1;", newText: "asked" }], [...Array(20_001).fill("a"), "last"]);
	await announce([call]);
	const same = "a\n".repeat(20_001);
	const { details } = await session.getToolDefinition("edit").execute(call.id, { path: call.path, edits: [{ oldText: `${same}last`, newText: `${same}next` }] },
		undefined, undefined, { sessionManager, cwd });
	assert.deepEqual(details.executed, { path: call.path, edits: [] });
	// Pi's edit also takes a lone CR for a line break. What is saved has the line breaks that it was given.
	for (const newText of ["a\r".repeat(20_001), `${"x".repeat(199)}\r\n`.repeat(9_990)]) {
		const other = newCall([{ oldText: "const row1 = 1;", newText: "asked" }], ["start"]);
		await announce([other]);
		const { details } = await session.getToolDefinition("edit").execute(other.id, { path: other.path, edits: [{ oldText: "start", newText }] },
			undefined, undefined, { sessionManager, cwd });
		assert.deepEqual(details.executed.edits, []);
	}
	const row = call.row();
	row.setExpanded(true);
	row.updateResult({ content: [], details, isError: false }, false);
	assert.match(strip(await settle(row)), /20002[^\n]*last[\s\S]*20002[^\n]*next/);
});

test("rows this version cannot redraw take nothing else off the screen", async () => {
	const { attachTree } = await import("../extensions/presentation/transcript.ts");
	const { Container, Text } = await import("@earendil-works/pi-tui");
	const chat = new Container(), row = newCall([{ oldText: "const row1 = 1;", newText: "x" }]).row(), root = new Container();
	const children = [new Text("before"), row, new Text("after")];
	for (const child of children) chat.addChild(child);
	root.addChild(chat);
	row.updateDisplay = undefined;
	assert.throws(() => attachTree(root), TypeError);
	assert.deepEqual(chat.children, children);
});
