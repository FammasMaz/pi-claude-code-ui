import { plainText, singleLine } from "../ansi";

// What to say about the tools of four packages, from their arguments and details: pi-subagents, rpiv-ask-user-question,
// rpiv-todo and pi-background-tasks. Others use the same names, and history keeps old formats, so whatever does not look
// as expected is left to the generic row.

export interface PackageRow {
	state?: "ok" | "error" | "running" | "cancelled";
	label?: string;
	text: string;
	note?: string;
	path?: string;
	usage?: { toolUses: unknown; tokens: unknown; durationMs: unknown };
	/** Under the row when it is open. */
	body?: string;
}

export interface PackageResult {
	rows: PackageRow[];
	failed?: boolean;
	/** What an open row shows: these rows, the text the tool returned, or both. */
	opens: "rows" | "text" | "both";
	/** Opening tells more than the closed row. */
	more?: boolean;
}

type Fields = Record<string, any>;

const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const str = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const number = (...values: unknown[]): unknown => values.find((value) => Number.isFinite(value));
const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

/** Some models send nested arguments as JSON text. The packages accept that, but the session keeps what was sent. */
function decoded(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try { return JSON.parse(value); } catch { return undefined; }
}

function list(value: unknown): Fields[] {
	const items = decoded(value);
	return Array.isArray(items) ? items.map((item) => fields(decoded(item))) : [];
}

function textLines(result: any): string[] {
	const text = Array.isArray(result?.content) ? str(result.content.find((block: any) => block?.type === "text")?.text) : "";
	return plainText(text).split("\n");
}

// --- subagent -----------------------------------------------------------------------------------

const agentName = (step: Fields): string => {
	const parallel = list(step.parallel);
	return parallel.length > 0 ? parallel.map(agentName).join(" + ") : str(step.agent) || "agent";
};

/** 0.91 takes a chain only in `options`, older versions beside the other arguments. */
const chainOf = (args: Fields): Fields[] => list(args.chain ?? fields(decoded(args.options)).chain);

function subagentCall(args: Fields): string | undefined {
	if (str(args.action)) return [str(args.action), str(args.id)].filter(Boolean).join(" ");
	const background = args.async === true ? " (background)" : "";
	const tasks = list(args.tasks), chain = chainOf(args);
	if (tasks.length > 0) return `${plural(tasks.length, "agent")}: ${tasks.map(agentName).join(", ")}${background}`;
	if (chain.length > 0) return `${chain.map(agentName).join(" → ")}${background}`;
	const text = [str(args.agent), str(args.task)].filter(Boolean).join(" · ") || str(args.workflow);
	return text ? text + background : undefined;
}

const progressOf = (child: Fields): Fields => fields(child.progress ?? child.progressSummary ?? child.activity ?? child);

type Child = Pick<PackageRow, "state" | "text">;

function childState(child: Fields, isPartial: boolean): Child {
	const progress = progressOf(child);
	const status = str(child.state) || str(child.status) || str(progress.status);
	const failed = (text: string): Child => {
		const reason = [child.error, child.errorMessage, progress.error, child.stderr].map(str).find(Boolean);
		return { state: "error", text: reason ? plainText(reason).split("\n").find((line) => line.trim()) ?? text : text };
	};
	if (child.interrupted || status === "paused") return { state: "cancelled", text: "Interrupted" };
	if (child.detached || status === "detached") return { state: "ok", text: "Running in background" };
	if (child.stopped || status === "stopped") return { state: "cancelled", text: "Stopped" };
	if (child.timedOut) return failed("Timed out");
	if (status === "pending") return { state: "running", text: "waiting" };
	// Without a status the exit code says nothing before the end: pi's example starts it at 0.
	if (status === "running" || (isPartial && !status)) {
		return { state: "running", text: [str(progress.currentTool), str(progress.currentToolArgs)].filter(Boolean).join(" ") || "thinking…" };
	}
	const ended = str(child.stopReason);
	const ok = (!status || status === "completed") && (child.exitCode ?? 0) === 0 && ended !== "error" && ended !== "aborted";
	return ok ? { state: "ok", text: "Done" } : failed(status === "aborted" || ended === "aborted" ? "Aborted" : status === "rejected" ? "Rejected" : "Failed");
}

/** Who the children of a workflow are, how long they took and what went wrong is only in its trace, at times. */
function traced(details: Fields, children: unknown, key: string): Fields[] {
	// Steering a child, asking for its state and using its result again are in the trace too.
	const runs = list(fields(details.workflow).trace).filter((step) => step.operation === "run" && step.state !== "reused");
	return list(children).map((child) => {
		const { agent, durationMs, error } = runs.filter((step) => step.key === child[key]).pop() ?? {};
		return { agent, durationMs, error, ...child };
	});
}

function subagentResult(details: Fields, result: any, isPartial: boolean, isError: boolean): PackageResult | undefined {
	if (details.mode === "management") return undefined;
	const children = [
		traced(details, details.results, "workflowKey"), traced(details, fields(details.workflowChildren).children, "childId"), list(details.progress),
	].find((found) => found.length > 0);
	if (!children && isError) {
		const reason = textLines(result).find((line) => line.trim() && !line.startsWith("Run fan-out:"));
		return reason ? { rows: [{ state: "error", text: reason }], failed: true, opens: "text", more: true } : undefined;
	}
	if (!children) {
		const id = str(details.asyncId);
		return id && !details.startFailed ? { rows: [{ text: "Running in background", note: id }], opens: "both", more: true } : undefined;
	}
	if (!children.every((child) => str(child.agent) || str(child.sessionName) || str(child.childId))) return undefined;
	const rows = children.map((child): PackageRow => {
		const progress = progressOf(child), used = fields(child.usage);
		return {
			...childState(child, isPartial), label: str(child.agent) || str(child.sessionName) || "agent",
			usage: { toolUses: progress.toolCount, tokens: number(progress.tokens, used.input + used.output), durationMs: number(progress.durationMs, child.durationMs) },
		};
	});
	// A workflow can expect a child to fail, and complete.
	const completed = fields(details.workflowChildren).workflowState === "completed";
	return { rows, failed: !isPartial && !completed && rows.some((row) => row.state === "error"), opens: "both", more: true };
}

// --- ask_user_question --------------------------------------------------------------------------

function askResult(args: Fields, details: Fields, result: any): PackageResult | undefined {
	if (!Array.isArray(details.answers) || typeof details.cancelled !== "boolean") return undefined;
	if (details.error) return { rows: [{ state: "error", text: textLines(result)[0] || str(details.error) }], failed: true, opens: "text" };
	if (details.cancelled) return { rows: [{ text: "No answer" }], opens: "rows" };
	const questions = list(args.questions), answers = list(details.answers);
	if (!answers.every((answer) => questions[answer.questionIndex])) return undefined;
	const rows = questions.map((question, index): PackageRow => {
		const answer = answers.find((candidate) => candidate.questionIndex === index);
		const typed = str(answer?.answer), labels = Array.isArray(answer?.selected) ? answer.selected.map(str) : [];
		if (answer?.kind === "option") labels.push(typed);
		const picks = labels.map((label) => label.replace(/\s*\(Recommended\)$/, ""));
		if (answer?.kind !== "option") picks.push(typed);
		return {
			label: questions.length > 1 ? str(question.header) || `${index + 1}.` : undefined,
			text: picks.filter(Boolean).join(", ") || (answer ? "(no input)" : "not answered"),
			note: str(answer?.notes), body: [str(question.question), str(answer?.preview)].filter(Boolean).join("\n"),
		};
	});
	if (str(details.globalNote)) rows.push({ label: "Note", text: details.globalNote });
	return rows.length > 0 ? { rows, opens: "rows", more: true } : undefined;
}

// --- todo ---------------------------------------------------------------------------------------

const TODO_MARKS: Record<string, string> = { pending: "○", in_progress: "◐", completed: "●", deleted: "⊘" };
const words = (status: unknown): string => str(status).replace(/_/g, " ");

function todoCall(args: Fields): string | undefined {
	const id = /^\d+$/.test(String(args.id)) ? `#${args.id}` : "";
	switch (args.action) {
		case "create": {
			const tasks = list(args.tasks);
			return tasks.length > 0 ? `Add ${plural(tasks.length, "task")}` : `Add ${str(args.subject)}`;
		}
		case "update": return [id, words(args.status)].filter(Boolean).join(" → ");
		case "delete": return `Delete ${id}`.trim();
		case "get": return `Show ${id}`.trim();
		case "list": return `List ${words(args.status)}`.trim();
		case "clear": return "Clear";
		default: return undefined;
	}
}

function todoResult(sent: Fields, details: Fields, result: any): PackageResult | undefined {
	const tasks = list(details.tasks);
	if (!Array.isArray(details.tasks) || !tasks.every((task) => Number.isInteger(task.id) && str(task.subject))) return undefined;
	const said = textLines(result)[0];
	if (details.error) return { rows: [{ state: "error", text: said || str(details.error) }], failed: true, opens: "text" };
	const args = { ...sent, ...fields(details.params) };
	const row = (task: Fields, note?: string): PackageRow => ({ text: `${TODO_MARKS[task.status] ?? "○"} #${task.id} ${str(task.subject)}`, note });
	switch (details.action) {
		// The snapshot holds every task; the new ones are its last.
		case "create": return tasks.length === 0 ? undefined : { rows: tasks.slice(-Math.max(1, list(args.tasks).length)).map((task) => row(task)), opens: "text" };
		case "update":
		case "delete":
		case "get": {
			const task = tasks.find((candidate) => String(candidate.id) === String(args.id));
			return task && { rows: [row(task, said.startsWith("No change") ? "no change" : undefined)], opens: "text", more: details.action === "get" };
		}
		case "list": {
			const shown = tasks.filter((task) => (args.includeDeleted || task.status !== "deleted") && (!args.status || task.status === args.status));
			const counts = args.status ? "" : Object.keys(TODO_MARKS).map((status) => [shown.filter((task) => task.status === status).length, words(status)])
				.filter(([count]) => count).map((part) => part.join(" ")).join(" · ");
			return { rows: [{ text: plural(shown.length, args.status ? `${words(args.status)} task` : "task"), note: counts }], opens: "text", more: shown.length > 0 };
		}
		case "clear": return { rows: [{ text: said || "Cleared" }], opens: "text" };
		default: return undefined;
	}
}

// ------------------------------------------------------------------------------------------------

/** The header of a known package's tool, or undefined for the generic one. */
export function packageCallSummary(name: string, sent: unknown): string | undefined {
	const args = fields(sent);
	const summary = name === "subagent" ? subagentCall(args)
		: name === "todo" ? todoCall(args)
			: name === "ask_user_question" ? list(args.questions).map((question) => str(question.header) || str(question.question)).filter(Boolean).join(" · ")
				: undefined;
	return summary ? singleLine(summary) : undefined;
}

export function packageResult(name: string, sent: unknown, result: any, isPartial: boolean, isError: boolean): PackageResult | undefined {
	const args = fields(sent), details = fields(result?.details);
	if (name === "subagent") return subagentResult(details, result, isPartial, isError);
	if (isError || isPartial) return undefined;
	if (name === "ask_user_question") return askResult(args, details, result);
	if (name === "todo") return todoResult(args, details, result);
	const task = name === "bg_run" ? fields(details.task) : {};
	return str(task.id) ? { rows: [{ text: "Started", note: task.id, path: str(task.outputPath) }], opens: "text", more: true } : undefined;
}

/** How many agents or questions one call stands for. */
export function packageCallCount(name: string, sent: unknown): number {
	const args = fields(sent);
	if (name === "ask_user_question") return list(args.questions).length || 1;
	if (name !== "subagent") return 1;
	if (str(args.action)) return 0;
	return list(args.tasks).length || chainOf(args).reduce((sum, step) => sum + (list(step.parallel).length || 1), 0) || 1;
}

/** A tool can fail without telling pi: these say so only in their details. */
export function resultFailed(name: string, result: any): boolean {
	if (name === "Agent") return result?.details?.status === "error" || result?.details?.status === "aborted";
	return packageResult(name, undefined, result, false, false)?.failed === true;
}
