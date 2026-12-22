import assert from "node:assert/strict";
import test from "node:test";

import { codemodeCalls, codemodeHeadline, codemodeOutput, formatCallDuration, packageCallCount, packageCallSummary, packageResultRows } from "../extensions/tool-details.ts";

const text = (...parts: string[]) => ({ content: parts.map((part) => ({ type: "text", text: part })) });

test("a script is named by its first line of code, not its comments", () => {
	assert.equal(codemodeHeadline({ code: "// @options: {}\n\n\tconst a = 1;\nb();" }), "const a = 1;");
	assert.equal(codemodeHeadline({ code: "// only a comment" }), "// only a comment");
	assert.equal(codemodeHeadline(undefined), "");
});

test("script output leaves out pi's header, and only that", () => {
	const header = "Script completed\nWall time 1.2 seconds\nOutput:\n";
	assert.equal(codemodeOutput(text(header, "hello")), "hello");
	assert.equal(codemodeOutput(text(header)), "");
	assert.equal(codemodeOutput(text("Script completed early")), "Script completed early");
	assert.equal(codemodeOutput(text(header, "==> text 1/2 <==\none\n==> text 2/2 <==\ntwo\n<console_output>\nlog\n</console_output>")), "one\ntwo\nlog");
	assert.equal(codemodeOutput(text(header, "a ==> text 1/2 <== b")), "a ==> text 1/2 <== b");
});

test("calls with cut-off or missing fields still list", () => {
	const calls = codemodeCalls({ details: { calls: [{ name: "read", args: '{"path":"a.ts"}', status: "ok" }, { name: "write", args: '{"content":"abc…' }, { args: "{}" }, null] } });
	assert.deepEqual(calls.map((call) => [call.name, call.args, call.status]), [["read", { path: "a.ts" }, "ok"], ["write", {}, "ok"]]);
	assert.equal(calls[1].rawArgs, '{"content":"abc…');
	assert.deepEqual(codemodeCalls({ details: { calls: "x" } }), []);
	assert.deepEqual([412, 12_400, 95_000].map(formatCallDuration), ["412ms", "12.4s", "1m 35s"]);
});

test("package calls are summarized, unknown tools are left alone", () => {
	assert.equal(packageCallSummary("ask_user_question", { questions: [{ header: "Format" }, { question: "Why?" }] }), "Format · Why?");
	assert.equal(packageCallSummary("todo", { action: "update", id: 2, status: "in_progress" }), "#2 → in progress");
	assert.equal(packageCallSummary("subagent", { tasks: [{ agent: "a" }, {}] }), "2 agents: a, agent");
	assert.equal(packageCallSummary("subagent", { action: "status" }), undefined);
	assert.equal(packageCallSummary("other", {}), undefined);
	assert.equal(packageCallCount("subagent", { tasks: [{}, {}] }), 2);
	assert.equal(packageCallCount("read", {}), 1);
});

test("package results become rows, and unknown shapes fall back", () => {
	const questions = [{ header: "Format" }, { header: "Scope" }];
	assert.deepEqual(
		packageResultRows("ask_user_question", { questions }, { details: { answers: [{ questionIndex: 1, answer: "All (Recommended)" }, { questionIndex: 0, selected: ["a", "b"] }] } }, false)?.map((row) => [row.label, row.text]),
		[["Scope", "All"], ["Format", "a, b"]],
	);
	const tasks = [{ id: 1, subject: "One", status: "completed" }, { id: 2, subject: "Two", status: "pending" }];
	assert.equal(packageResultRows("todo", { action: "list" }, { details: { tasks } }, false)?.[0].text, "2 tasks");
	assert.equal(packageResultRows("todo", { action: "list" }, { details: { tasks } }, true)?.length, 2);
	const agents = [{ agent: "a", exitCode: 0 }, { agent: "b", exitCode: 1, error: "boom" }, { agent: "c", exitCode: -1, progress: { status: "running" } }];
	assert.deepEqual(packageResultRows("subagent", {}, { details: { results: agents } }, false)?.map((row) => row.status), ["ok", "error", "running"]);
	for (const name of ["ask_user_question", "todo", "subagent", "bg_run", "other"]) {
		for (const details of [undefined, null, "x", {}, { error: "bad" }]) assert.equal(packageResultRows(name, undefined, { details }, false), undefined, `${name} ${JSON.stringify(details)}`);
	}
});
