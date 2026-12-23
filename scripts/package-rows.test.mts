import { hostApi, rowRenderers } from "./host-api.mjs";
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
const plain = (lines: string[]) => lines.join("\n").replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, "").replace(/ +$/gm, "").trim();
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
	assert.match(open, /✓ reviewer Done[^\n]*\n\s+All good\.\n\s+Really\./);

	// Running children have an exit code already.
	const running = child("reviewer", { progress: { status: "running", currentTool: "bash", currentToolArgs: "npm\ntest", toolCount: 1, tokens: 0, durationMs: 0 }, progressSummary: undefined });
	assert.match(show("subagent", args, { mode: "single", results: [running] }, "(running...)", { isPartial: true })[0], /… reviewer bash npm test · 1 tool use$/);

	// What an agent does changes all the time, the height of its row does not.
	const busy = child("reviewer", { progress: { status: "running", currentTool: "bash", currentToolArgs: "x".repeat(200), toolCount: 1, tokens: 5200, durationMs: 9000 }, progressSummary: undefined });
	assert.equal(show("subagent", args, { mode: "single", results: [busy] }, "", { isPartial: true })[0].split("\n").length, 2);
	assert.equal(show("Agent", { description: "Look" }, { status: "running", activity: "y".repeat(60), modelName: "some-model", turnCount: 3, toolUses: 12, tokens: "12.3k tokens", durationMs: 90_000 }, "", { isPartial: true })[0].split("\n").length, 2);
	assert.match(show("Agent", { description: "Look" }, { status: "running", activity: "running\nnpm test" }, "", { isPartial: true })[0], /└ running npm test$/);
	// All tasks of an open list, as in any other open row.
	const tasks = Array.from({ length: 12 }, (_, i) => `#${i + 1} [pending] Task ${i + 1}`).join("\n");
	assert.match(show("TaskList", {}, undefined, tasks)[1], /#12 /);

	const states = [child("a", { exitCode: 1, error: "\n\x1b[31mno key\x1b[0m\nmore" }), child("b", { exitCode: 1, interrupted: true }), child("c", { exitCode: 1, stopped: true }),
		child("d", { exitCode: 1, timedOut: true }), child("e", { detached: true, exitCode: -1 }), child("f", { exitCode: 2 })];
	const [several] = show("subagent", { tasks: states.map(({ agent }) => ({ agent, task: "x" })) }, { mode: "parallel", results: states }, "report", { isError: true });
	assert.match(several, /Subagent 6 agents: a, b, c, d, e, f\n\s+└ ✗ a no key [\s\S]*⊘ b Interrupted [\s\S]*⊘ c Stopped [\s\S]*✗ d Timed out [\s\S]*✓ e Running in background/);
	assert.match(several, /✗ f Failed · /);
});

test("subagent: workflows, background runs and management calls", () => {
	const children = [{ childId: "1", agent: "scout", state: "completed" }, { childId: "2", agent: "worker", state: "running", activity: { currentTool: "edit", toolCount: 2 } }, { childId: "3", sessionName: "checks", state: "pending" }];
	const [live] = show("subagent", { chain: [{ agent: "scout", task: "x" }, { parallel: [{ agent: "worker" }, { agent: "checks" }] }] },
		{ mode: "workflow", results: [], workflowChildren: { children } }, "Workflow running.", { isPartial: true });
	assert.match(live, /Subagent scout → worker \+ checks\n\s+└ ✓ scout Done\n\s+… worker edit · 2 tool uses\n\s+… checks waiting/);
	assert.match(show("subagent", { agent: "a", task: "b", async: true }, { mode: "single", results: [], asyncId: "run-1" }, "Started")[0], /a · b \(background\)\n\s+└ Running in background · run-1 \(/);
	assert.match(show("subagent", { action: "status", id: "run-1" }, { mode: "management", results: [], asyncId: "run-1" }, "a\nb")[0], /Subagent status run-1\n\s+└ 2 lines returned/);

	// The trace names a child that failed and says why; when the whole call fails, only its text is left.
	const args = { tasks: [{ agent: "scout" }, { agent: "delegate" }] };
	const trace = [{ key: "t1", state: "started", agent: "scout" }, { key: "t2", state: "started", agent: "delegate" }, { key: "t1", state: "completed", agent: "scout", durationMs: 2000 }].map((step) => ({ operation: "run", ...step }));
	const failing = { mode: "workflow", results: [], workflow: { trace: [...trace, { operation: "run", key: "t2", state: "failed", agent: "delegate", error: "overloaded" }] }, workflowChildren: { children: [{ childId: "t1", state: "completed" }, { childId: "t2", state: "failed" }] } };
	assert.match(show("subagent", args, failing, "", { isPartial: true })[0], /✓ scout Done · 2s\n\s+✗ delegate overloaded$/);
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
		assert.match(closed, /Ask User Question Library · Scope · When\n\s+└ Library zod\n\s+Scope All, Docs, and tests · carefully\n\s+When not answered\n\s+Note no rush \(/);
		assert.match(open, /Library zod\n\s+Which one\?\n[\s\S]*When not answered\n\s+Now\?/);
	}
	assert.match(show("ask_user_question", { questions: questions.slice(0, 1) }, { answers: [{ questionIndex: 0, kind: "custom", answer: null }], cancelled: false })[0], /└ \(no input\)/);
	const [, preview] = show("ask_user_question", { questions: questions.slice(0, 2) }, { answers: [{ questionIndex: 0, kind: "option", answer: "zod (Recommended)", preview: "z.object(\n  {})" }, { questionIndex: 1, kind: "custom", answer: "as is (Recommended)" }], cancelled: false }, "x");
	assert.match(preview, /Library zod\n\s+Which one\?\n\s+z\.object\(\n\s+\{\}\)\n\s+Scope as is \(Recommended\)\n/);
	const declined = show("ask_user_question", { questions }, { answers, cancelled: true }, "User declined to answer questions");
	for (const text of declined) assert.match(text, /└ No answer$/);
	assert.match(show("ask_user_question", { questions }, { answers: [], cancelled: true, error: "no_ui" }, "Error: UI not available")[0], /└ ✗ Error: UI not available/);
	assert.match(show("ask_user_question", { questions: "[{" }, undefined, "ok")[0], /└ ok$/);
});

test("todo: only the tasks a call is about", () => {
	const tasks = [{ id: 1, subject: "Read", status: "completed" }, { id: 2, subject: "Write", status: "in_progress" }, { id: 3, subject: "Old", status: "deleted" }, { id: 4, subject: "Test", status: "pending" }, { id: 5, subject: "Ship\n\x1b[2Jit", status: "pending" }];
	const todo = (params: any, text = "", more = {}) => show("todo", params, { action: params.action, params, tasks, nextId: 6, ...more }, text);
	assert.match(todo({ action: "create", tasks: [{ subject: "Test" }, { subject: "Ship" }] })[0], /Todo Add 2 tasks\n\s+└ ○ #4 Test\n\s+○ #5 Ship it$/);
	assert.match(todo({ action: "create", subject: "Ship" })[0], /Todo Add Ship\n\s+└ ○ #5 Ship it$/);
	assert.match(todo({ action: "update", id: 2, status: "in_progress" }, "Updated #2 (pending → in_progress)")[0], /Todo #2 → in progress\n\s+└ ◐ #2 Write$/);
	assert.match(todo({ action: "update", id: 2, status: "in_progress" }, "No change: #2 already matches")[0], /◐ #2 Write · no change$/);
	assert.match(todo({ action: "delete", id: 3 })[0], /Todo Delete #3\n\s+└ ⊘ #3 Old$/);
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
	// Pi's example.
	assert.match(show("todo", { action: "add", text: "x" }, { action: "add", todos: [], nextId: 2 }, "Added todo #1: x")[0], /Todo action: add\n\s+└ Added todo #1: x/);
});

test("bg_run names the task and where its output goes", () => {
	const [closed, open] = show("bg_run", { command: "npm run dev", name: "Dev server", isAgent: false }, { task: { id: "bg-1", status: "running", outputPath: join(agentDir, ".pi/tasks/bg-1.log") } }, "Started background task\nPID: 1");
	assert.match(closed, /● Background Run Dev server\n\s+└ Started · bg-1 · \.pi\/tasks\/bg-1\.log \(/);
	assert.match(open, /PID: 1/);
	assert.match(show("bg_run", { command: "x" }, { task: { id: "bg-1", outputPath: "a\n\x1b[2Jb" } })[0], /└ Started · bg-1 · a b \(/);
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
