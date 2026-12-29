import { hostApi, nameStepDots, rowRenderers } from "./host-api.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

process.env.COLORTERM = "truecolor";
const agentDir = mkdtempSync(join(tmpdir(), "package-rows-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false }));
test.after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const { ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
(await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).initTheme("dark", false);
(await import("../extensions/index.ts")).default({
	...hostApi, registerTool() {}, registerCommand() {}, registerShortcut() {}, on() {}, getThinkingLevel: () => "off", getAllTools: () => [],
} as any);

const { resultFailed } = await import("../extensions/presentation/tools/packages.ts");
const ui = { terminal: {}, requestRender() {} } as any;
const plain = (lines: string[]) => nameStepDots(lines.join("\n")).replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, "").replace(/ +$/gm, "").trim();
/** What the row shows closed and open. */
function show(name: string, args: any, details: any, text = "", { isError = false, isPartial = false } = {}): [string, string] {
	const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, rowRenderers(name), ui, agentDir) as any;
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text }], details, isError }, isPartial);
	const closed = plain(row.render(100));
	row.setExpanded(true);
	return [closed, plain(row.render(100))];
}

// Fields of pi-subagents 0.91.0.
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 };
const child = (agent: string, more = {}) => ({ index: 0, agent, task: "[prompt redacted]", exitCode: 0, usage, progressSummary: { toolCount: 3, tokens: 5200, durationMs: 12_000 }, ...more });

test("subagent: each agent has its state, what it is doing and what it used", () => {
	const args = { agent: "reviewer", task: "Look at\nthe diff" };
	const [closed, open] = show("subagent", args, { mode: "single", results: [child("reviewer")] }, "All good.\nReally.");
	assert.match(closed, /Subagent reviewer · Look at the diff\n\s+└ ✓ reviewer Done · 3 tool uses · 5\.2k tokens · 12s \(/);
	assert.match(open, /├ ✓ reviewer Done[^\n]*\n\s+└ All good\.\n\s+Really\./);

	// Running children have an exit code already.
	const running = child("reviewer", { progress: { status: "running", currentTool: "bash", currentToolArgs: "npm\ntest", toolCount: 1, tokens: 0, durationMs: 0 }, progressSummary: undefined });
	assert.match(show("subagent", args, { mode: "single", results: [running] }, "(running...)", { isPartial: true })[0], /… reviewer bash npm test · 1 tool use$/);

	// What an agent does changes all the time, the height of its row does not.
	const busy = child("reviewer", { progress: { status: "running", currentTool: "bash", currentToolArgs: "x".repeat(200), toolCount: 1, tokens: 5200, durationMs: 9000 }, progressSummary: undefined });
	const [busyClosed] = show("subagent", args, { mode: "single", results: [busy] }, "", { isPartial: true });
	assert.equal(busyClosed.split("\n").length, 2);
	assert.match(busyClosed, /5\.2k tokens · 9s$/, "running subagent clips args first and keeps usage");
	// At narrow widths (45 cols), running subagent keeps its dot and agent name instead of letting stats erase them.
	const narrowRow = new ToolExecutionComponent("subagent", "narrow", args, { showImages: false }, rowRenderers("subagent"), ui, agentDir) as any;
	narrowRow.setArgsComplete();
	narrowRow.updateResult({ content: [{ type: "text", text: "" }], details: { mode: "single", results: [child("scout", { progress: { status: "running", currentTool: "bash", currentToolArgs: "x".repeat(100), toolCount: 12, tokens: 45_600, durationMs: 96_000 }, progressSummary: undefined })] } }, true);
	assert.match(plain(narrowRow.render(45)), /… scout /);
	const [agentClosed, agentOpen] = show("Agent", { description: "Look" }, { status: "running", activity: "y".repeat(60), modelName: "some-model", turnCount: 3, toolUses: 12, tokens: "12.3k tokens", durationMs: 90_000 }, "", { isPartial: true });
	assert.equal(agentClosed.split("\n").length, 2);
	assert.match(agentClosed, /12\.3k tokens · 1m 30s$/, "running Agent clips activity first and keeps stats");
	assert.ok(agentOpen.includes("y".repeat(60)), "expanded running Agent shows full activity");
	// Clipped running Agent preserves muted color ANSI on its stats suffix after cutToWidth resets the left half.
	const agentRow = new ToolExecutionComponent("Agent", "agent-ansi", { description: "Look" }, { showImages: false }, rowRenderers("Agent"), ui, agentDir) as any;
	agentRow.setArgsComplete();
	agentRow.updateResult({ content: [{ type: "text", text: "" }], details: { status: "running", activity: "y".repeat(80), toolUses: 3, durationMs: 4500 } }, true);
	const agentLine = agentRow.render(80).find((line: string) => line.includes("3 tool uses")) ?? "";
	assert.match(agentLine, /…\x1b\[[0-9;]*m\x1b\[38;2;[0-9;]+m · 3 tool uses · 4\.5s/);
	assert.match(show("Agent", { description: "Look" }, { status: "running", activity: "running\nnpm test" }, "", { isPartial: true })[0], /└ running npm test$/);
	// Subagent error field without exitCode, cancelled/unknown statuses, string non-zero exitCode, and sub-second precision.
	assert.match(show("subagent", args, { mode: "single", results: [{ agent: "review", error: "bad" }] })[0], /✗ review bad/);
	assert.equal(resultFailed("subagent", { details: { mode: "single", results: [{ agent: "review", error: "bad" }] } }), true);
	assert.match(show("subagent", args, { mode: "single", results: [{ agent: "review", status: "cancelled", exitCode: 0 }] })[0], /… review Cancelled/);
	assert.match(show("subagent", args, { mode: "single", results: [{ agent: "review", status: "crashed", exitCode: 0 }] })[0], /✗ review Failed/);
	assert.match(show("subagent", args, { mode: "single", results: [{ agent: "review", exitCode: "1" }] })[0], /✗ review Failed/);
	assert.equal(resultFailed("subagent", { details: { mode: "single", results: [{ agent: "review", exitCode: "1" }] } }), true);
	assert.match(show("subagent", args, { mode: "single", results: [{ agent: "scout", exitCode: 0, progress: { status: "done", durationMs: 250 } }] })[0], /✓ scout Done · 250ms$/);
	assert.match(show("subagent", args, { mode: "single", results: [{ agent: "scout", exitCode: 0, durationMs: 1500 }] })[0], /✓ scout Done · 1\.5s$/);
	// Long package call titles are capped at 100 chars so closed headers stay compact.
	const longCallTitle = show("subagent", { agent: "reviewer", task: "word ".repeat(40) }, { mode: "single", results: [child("reviewer")] })[0].split("└")[0].replace(/\s+/g, " ");
	assert.ok(longCallTitle.length < 130 && longCallTitle.includes("..."), longCallTitle);
	// All tasks of an open list, as in any other open row.
	const tasks = Array.from({ length: 12 }, (_, i) => `#${i + 1} [pending] Task ${i + 1}`).join("\n");
	assert.match(show("TaskList", {}, undefined, tasks)[1], /#12 /);

	const states = [child("a", { exitCode: 1, error: "\n\x1b[31mno key\x1b[0m\nmore" }), child("b", { exitCode: 1, interrupted: true }), child("c", { exitCode: 1, stopped: true }),
		child("d", { exitCode: 1, timedOut: true }), child("e", { detached: true, exitCode: -1 }), child("f", { exitCode: 2 })];
	const [several, opened] = show("subagent", { tasks: states.map(({ agent }) => ({ agent, task: "x" })) }, { mode: "parallel", results: states }, "report", { isError: true });
	assert.match(several, /Subagent 6 agents: a, b, c, d, e, f\n\s+├ ✗ a no key [\s\S]*… b Interrupted [\s\S]*… c Stopped [\s\S]*✗ d Timed out [\s\S]*✓ e Running in background/);
	assert.match(several, /✗ f Failed · /);
	assert.match(opened, /✗ a no key · [^\n]*12s\n\s+│ more\n/);
	const long = child("a", { exitCode: 1, error: Array.from({ length: 5000 }, (_, i) => `at ${i + 1}`).join("\n") });
	const cut = show("subagent", args, { mode: "single", results: [long] }, "", { isError: true })[1].slice(-200);
	assert.match(cut, /at 4000\n.*1000 more lines[^\n]*\n[^\n]*\)$/);
});

test("subagent: workflows, background runs and management calls", () => {
	const children = [{ childId: "1", agent: "scout", state: "completed" }, { childId: "2", agent: "worker", state: "running", activity: { currentTool: "edit", toolCount: 2 } }, { childId: "3", sessionName: "checks", state: "pending" }];
	const [live] = show("subagent", { chain: [{ agent: "scout", task: "x" }, { parallel: [{ agent: "worker" }, { agent: "checks" }] }] },
		{ mode: "workflow", results: [], workflowChildren: { children } }, "Workflow running.", { isPartial: true });
	assert.match(live, /Subagent scout → worker \+ checks\n\s+├ ✓ scout Done\n\s+├ … worker edit · 2 tool uses\n\s+└ … checks waiting/);
	assert.match(show("subagent", { agent: "a", task: "b", async: true }, { mode: "single", results: [], asyncId: "run-1" }, "Started")[0], /a · b \(background\)\n\s+└ Running in background · run-1 \(/);
	assert.match(show("subagent", { action: "status", id: "run-1" }, { mode: "management", results: [], asyncId: "run-1" }, "a\nb")[0], /Subagent status run-1\n\s+└ 2 lines returned/);

	// The trace names a child that failed and says why; when the whole call fails, only its text is left.
	const args = { tasks: [{ agent: "scout" }, { agent: "delegate" }] };
	const trace = [{ key: "t1", state: "started", agent: "scout" }, { key: "t2", state: "started", agent: "delegate" }, { key: "t1", state: "completed", agent: "scout", durationMs: 2000 }].map((step) => ({ operation: "run", ...step }));
	const failing = { mode: "workflow", results: [], workflow: { trace: [...trace, { operation: "run", key: "t2", state: "failed", agent: "delegate", error: "overloaded" }] }, workflowChildren: { children: [{ childId: "t1", state: "completed" }, { childId: "t2", state: "failed" }] } };
	assert.match(show("subagent", args, failing, "", { isPartial: true })[0], /├ ✓ scout Done · 2s\n\s+└ ✗ delegate overloaded$/);
	const { progressSummary: _, ...result } = child("scout", { workflowKey: "t1", usage: { ...usage, input: 2400, output: 80 } });
	assert.match(show("subagent", args, { mode: "workflow", results: [result], workflow: { trace } }, "Workflow completed.")[0], /✓ scout Done · 2\.5k tokens · 2s/);
	// Using a result again, asking about a child and steering it after its end do not change how it went.
	const later = [{ operation: "run", key: "t1", state: "reused", agent: "scout" }, { operation: "steer", key: "t1", state: "missed", error: "complete" }];
	const reused = { mode: "workflow", results: [result], workflow: { trace: [...trace, ...later] } };
	assert.match(show("subagent", args, reused, "Workflow completed.")[0], /✓ scout Done · 2\.5k tokens · 2s/);
	assert.equal(resultFailed("subagent", { details: reused }), false);
	const handled = (workflowState: string) => ({ details: { mode: "workflow", results: [result, child("delegate", { exitCode: 1 })], workflowChildren: { workflowState } } });
	assert.deepEqual(["completed", "failed"].map((state) => resultFailed("subagent", handled(state))), [false, true]);
	const chain = { options: { chain: [{ agent: "a" }, { agent: "b" }] }, async: false };
	assert.match(show("subagent", chain, undefined, "x\ny")[0], /Subagent a → b/);
	const [closed, open] = show("subagent", args, undefined, "Run fan-out: 2/64 used, 62 remaining\nWorkflow failed: overloaded\nCall trace:", { isError: true });
	assert.match(closed, /└ ✗ Workflow failed: overloaded \(/);
	assert.match(open, /└ Run fan-out[^\n]*\n\s+Workflow failed: overloaded\n\s+Call trace:$/);
});

test("subagent: pi's example of the same name", () => {
	const args = { chain: [{ agent: "scout", task: "x" }, { agent: "planner", task: "y" }] };
	// 1.0.1 starts exitCode at 0 or -1 and has no status; 1.11.0 has one and leaves exitCode null.
	for (const running of [{ agent: "scout", exitCode: 0, stderr: "" }, { agent: "scout", exitCode: -1, stderr: "" }, { agent: "scout", exitCode: null, status: "running", stderr: "" }]) {
		assert.match(show("subagent", args, { mode: "chain", results: [running] }, "", { isPartial: true })[0], /Subagent scout → planner\n\s+└ … scout thinking…$/);
	}
	assert.match(show("subagent", args, { mode: "chain", results: [{ agent: "scout", exitCode: 0, stopReason: "error", errorMessage: "overloaded" }] })[0], /✗ scout overloaded/);
	assert.match(show("subagent", args, { mode: "chain", results: [{ agent: "scout", exitCode: null, status: "aborted" }] })[0], /✗ scout Aborted/);
	assert.match(show("subagent", args, { mode: "chain", results: [{ agent: "scout", exitCode: null, status: "completed" }] })[0], /✓ scout Done/);
});

test("ask_user_question: answers, notes and what was left open", () => {
	const questions = [{ header: "Library", question: "Which one?", options: [] }, { header: "Scope", question: "How far?", options: [] }, { header: "When", question: "Now?", options: [] }];
	const answers = [{ questionIndex: 1, question: "How far?", kind: "multi", selected: ["All (Recommended)", "Docs"], answer: "and\ntests", notes: "carefully" }, { questionIndex: 0, question: "Which one?", kind: "option", answer: "zod" }];
	const details = { answers, cancelled: false, globalNote: "no rush", unanswered: [2] };
	for (const sent of [questions, JSON.stringify(questions)]) {
		const [closed, open] = show("ask_user_question", { questions: sent }, details, "User has answered your questions: …");
		assert.match(closed, /Ask User Question Library · Scope · When\n\s+├ Library zod\n\s+├ Scope All, Docs, and tests · carefully\n\s+├ When not answered\n\s+└ Note no rush \(/);
		assert.match(open, /├ Library zod\n\s+│ Which one\?\n[\s\S]*When not answered\n\s+│ Now\?/);
	}
	assert.match(show("ask_user_question", { questions: questions.slice(0, 1) }, { answers: [{ questionIndex: 0, kind: "custom", answer: null }], cancelled: false })[0], /└ \(no input\)/);
	const [, preview] = show("ask_user_question", { questions: questions.slice(0, 2) }, { answers: [{ questionIndex: 0, kind: "option", answer: "zod (Recommended)", preview: "z.object(\n  {})" }, { questionIndex: 1, kind: "custom", answer: "as is (Recommended)" }], cancelled: false }, "x");
	assert.match(preview, /├ Library zod\n\s+│ Which one\?\n\s+│ z\.object\(\n\s+│\s+\{\}\)\n\s+└ Scope as is \(Recommended\)\n/);
	const declined = show("ask_user_question", { questions }, { answers, cancelled: true }, "User declined to answer questions");
	for (const text of declined) assert.match(text, /└ No answer$/);
	assert.match(show("ask_user_question", { questions }, { answers: [], cancelled: true, error: "no_ui" }, "Error: UI not available")[0], /└ ✗ Error: UI not available/);
	assert.match(show("ask_user_question", { questions }, { error: "no_ui" }, "Error: UI not available")[0], /└ ✗ Error: UI not available$/, "without `answers`");
	assert.match(show("ask_user_question", { questions: questions.slice(0, 1) }, { answers: [{ questionIndex: "0", kind: "option", answer: "zod" }] })[0], /└ zod \(/);
	// Historical answer.question fallback and no useless toggle hint when there is no question body or preview.
	const [askFromAnswerClosed, askFromAnswerOpen] = show("ask_user_question", { questions: [{ header: "When?" }] }, { answers: [{ questionIndex: 0, question: "When exactly?", kind: "option", answer: "Yes" }] });
	assert.match(askFromAnswerClosed, /└ Yes \(/);
	assert.match(askFromAnswerOpen, /When exactly\?/);
	assert.match(show("ask_user_question", { questions: [{ header: "When?" }] }, { answers: [{ questionIndex: 0, kind: "option", answer: "Yes" }] })[0], /└ Yes$/);
	const noted = show("ask_user_question", { questions: questions.slice(0, 1) }, { answers: [{ questionIndex: 0, kind: "custom", answer: "one\ntwo", notes: "no rush" }] })[1];
	assert.match(noted, /└ one · no rush\n\s+two\n/);
	assert.match(show("ask_user_question", { questions: "[{" }, undefined, "ok")[0], /└ ok$/);
	assert.match(show("ask_user_question", { questions }, { answers })[0], /├ Library zod\n/, "without `cancelled`");
});

test("todo: only the tasks a call is about", () => {
	const tasks = [{ id: 1, subject: "Read", status: "completed" }, { id: 2, subject: "Write", status: "in_progress" }, { id: 3, subject: "Old", status: "deleted" }, { id: 4, subject: "Test", status: "pending" }, { id: 5, subject: "Ship\n\x1b[2Jit", status: "pending" }];
	const todo = (params: any, text = "", more = {}) => show("todo", params, { action: params.action, params, tasks, nextId: 6, ...more }, text);
	assert.match(todo({ action: "create", tasks: [{ subject: "Test" }, { subject: "Ship" }] })[0], /Todo Add 2 tasks\n\s+├ ○ #4 Test\n\s+└ ○ #5 Ship it \(ctrl\+o to toggle\)$/);
	assert.match(todo({ action: "create", subject: "Test" }, "", { tasks: [{ id: 4, subject: "Test", status: "pending" }] })[0], /Todo Add Test\n\s+└ ○ #4 Test$/);
	assert.match(todo({ action: "create", subject: "Ship" })[0], /Todo Add Ship\n\s+└ ○ #5 Ship it \(ctrl\+o to toggle\)$/);
	// String and non-numeric IDs from historical todo snapshots.
	assert.match(show("todo", { action: "list" }, { action: "list", tasks: [{ id: "1", subject: "String id", status: "pending" }] }, "raw")[0], /└ 1 task · 1 pending \(/);
	assert.match(show("todo", { action: "get", id: "abc" }, { action: "get", tasks: [{ id: "abc", subject: "Alpha", status: "pending" }] }, "")[0], /Todo Show #abc\n\s+└ ○ #abc Alpha$/);
	assert.match(todo({ action: "update", id: 2, status: "in_progress" }, "Updated #2 (pending → in_progress)")[0], /Todo #2 → in progress\n\s+└ ◐ #2 Write$/);
	const active = tasks.map((task) => ({ ...task, activeForm: "Writing it" }));
	assert.match(todo({ action: "update", id: 2 }, "", { tasks: active })[0], /◐ #2 Write · Writing it$/);
	// The text of the tool names neither.
	assert.match(todo({ action: "update", id: 2 }, "Updated #2 (pending → in_progress)", { tasks: active })[1], /└ ◐ #2 Write · Writing it$/);
	assert.match(todo({ action: "list" }, "a", { tasks: active })[1], /├ ● #1 Read\n\s+├ ◐ #2 Write · Writing it\n\s+├ ○ #4 Test\n\s+└ ○ #5 Ship\n\s+it$/);
	assert.match(todo({ action: "get", id: 4 }, "", { tasks: active })[0], /○ #4 Test$/);
	assert.match(todo({ action: "list" }, "", { action: undefined })[0], /└ 4 tasks/);
	assert.match(todo({ action: "update", id: 2, status: "in_progress" }, "No change: #2 already matches")[0], /◐ #2 Write · no change$/);
	assert.match(todo({ action: "delete", id: 3 })[0], /Todo Delete #3\n\s+└ ⊘ #3 Old$/);
	const [cutTitle, whole] = todo({ action: "create" }, "", { tasks: [{ id: 1, subject: `Title ${"x".repeat(120)}`, status: "pending" }] });
	assert.match(cutTitle.replace(/\n\s+/g, " "), /x… \(ctrl\+o to toggle\)$/);
	assert.equal(whole.match(/x/g)?.length, 120);
	const [got, opened] = todo({ action: "get", id: 1 }, "#1 [completed] Read\n  description: all of it");
	assert.match(got, /● #1 Read \(/);
	assert.match(opened, /└ #1 \[completed\] Read\n\s+description: all of it/);
	assert.equal(opened.split("Read").length, 2);
	assert.match(todo({ action: "list" })[0], /└ 4 tasks · 2 pending · 1 in progress · 1 completed \(/);
	assert.match(todo({ action: "list", includeDeleted: true })[0], /└ 5 tasks · .*1 deleted/);
	assert.match(todo({ action: "list", status: "pending" })[0], /Todo List pending\n\s+└ 2 pending tasks \(/);
	assert.match(todo({ action: "clear" }, "Cleared 5 tasks", { tasks: [] })[0], /Todo Clear\n\s+└ Cleared 5 tasks$/);
	const [failed] = todo({ action: "update", id: 9 }, "Error: #9 not found", { error: "#9 not found" });
	assert.match(failed, /└ ✗ Error: #9 not found/);
	// It says why on more than one line, or has no list of tasks.
	for (const more of [{}, { tasks: undefined }]) {
		const [first, all] = todo({ action: "update", id: 9 }, "Error: #9 not found\nTry list", { error: "#9 not found", ...more });
		assert.match(first, /└ ✗ Error: #9 not found \(ctrl\+o to toggle\)$/);
		assert.match(all, /└ Error: #9 not found\n\s+Try list$/);
	}
	assert.equal(resultFailed("todo", { details: { error: "#9 not found" } }), true);
	// Pi's example.
	assert.match(show("todo", { action: "add", text: "x" }, { action: "add", todos: [], nextId: 2 }, "Added todo #1: x")[0], /Todo action: add\n\s+└ Added todo #1: x/);
});

test("bg_run names the task and where its output goes", () => {
	const [closed, open] = show("bg_run", { command: "npm run dev", name: "Dev server", isAgent: false }, { task: { id: "bg-1", status: "running", outputPath: join(agentDir, ".pi/tasks/bg-1.log") } }, "Started background task\nPID: 1");
	assert.match(closed, /● Background Run Dev server\n\s+└ Started · bg-1 · \.pi\/tasks\/bg-1\.log \(/);
	assert.match(open, /├ Started · bg-1 · \.pi\/tasks\/bg-1\.log\n\s+└ Started background task\n\s+PID: 1/);
	assert.match(show("bg_run", { command: "x" }, { task: { id: "bg-1", outputPath: "a\n\x1b[2Jb" } })[0], /└ Started · bg-1 · a b$/);
	assert.match(show("bg_run", { command: "x" }, undefined, "no such directory", { isError: true })[0], /Background Run x\n\s+└ no such directory/);
});

test("results in another format, broken or from an old session, keep the generic row", () => {
	const generic = /└ 2 lines returned/, questions = [{ question: "a" }];
	for (const [name, args, details] of [
		["subagent", {}, { results: [{ title: "ok" }] }], ["subagent", {}, { results: [null] }],
		["todo", { action: "create" }, { action: "create", tasks: [{}] }], ["todo", { action: "list" }, { action: "list", tasks: [null] }],
		["todo", { action: "get" }, { action: "get", tasks: [null] }], ["todo", { action: "create" }, { action: "create", tasks: [] }],
		...[4294967296, -1, "x"].map((questionIndex) => ["ask_user_question", { questions }, { answers: [{ questionIndex }], cancelled: false }]),
	] as [string, any, any][]) {
		assert.match(show(name, args, details, "one\ntwo")[0], generic, JSON.stringify([name, details]));
		assert.equal(resultFailed(name, { details }), false);
	}
	for (const name of ["subagent", "ask_user_question", "todo", "bg_run"]) {
		for (const args of [undefined, null, {}, { tasks: 5, chain: "x", questions: {}, id: {} }, { tasks: [null, 1], questions: [null], action: 7 }]) {
			for (const details of [undefined, null, "x", {}, { results: "x", answers: 1, tasks: 1, task: 1 }, { results: [], answers: [null], cancelled: false }, { results: [null], tasks: [null], action: "list", answers: [], cancelled: false }]) {
				for (const isPartial of [true, false]) {
					const [closed, open] = show(name, args, details, "one\ntwo", { isPartial });
					assert.doesNotMatch(closed + open, /undefined|NaN|\[object/, JSON.stringify([name, args, details]));
					if (!isPartial) assert.match(closed, /└ \S/);
				}
			}
		}
	}
});
