// What to say about Code Mode scripts and popular packages' tools. Text only: index.ts draws it.
// Args and details come from other packages and old sessions, so every field may be missing.

export type DetailStatus = "ok" | "error" | "running" | "cancelled";

/** One line under a tool row: `● label text · note`, with the rest shown when expanded. */
export interface DetailRow {
	status?: DetailStatus;
	label?: string;
	text?: string;
	note?: string;
	/** Drawn under the row when expanded. */
	body?: string;
}

export interface CodemodeCall {
	name: string;
	args: Record<string, unknown>;
	/** The arguments as sent, when they were cut short and no longer parse. */
	rawArgs: string;
	status: DetailStatus;
	durationMs?: number;
	error?: string;
	cost?: number;
}

const record = (value: unknown): Record<string, any> =>
	value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.map(record) : []);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

function resultText(result: any): string {
	return list(result?.content).filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join("\n");
}

// --- Code Mode ---------------------------------------------------------------------------------

export function codemodeSource(args: any): string {
	return typeof args?.code === "string" ? args.code.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").trimEnd() : "";
}

/** The script's first line of code; comments and pi's `// @options:` line say little. */
export function codemodeHeadline(args: any): string {
	const lines = codemodeSource(args).split("\n").map((line) => line.trim()).filter(Boolean);
	return lines.find((line) => !line.startsWith("//")) ?? lines[0] ?? "";
}

const CALL_STATUSES = new Set(["ok", "error", "running", "cancelled"]);

export function codemodeCalls(result: any): CodemodeCall[] {
	return list(result?.details?.calls).filter((call) => str(call.name)).map((call) => {
		const rawArgs = typeof call.args === "string" ? call.args : "";
		let args = {};
		try { args = record(JSON.parse(rawArgs)); } catch { /* cut short */ }
		return {
			name: call.name,
			args,
			rawArgs,
			status: CALL_STATUSES.has(call.status) ? call.status : "ok",
			durationMs: typeof call.durationMs === "number" ? call.durationMs : undefined,
			error: str(call.error) || undefined,
			cost: typeof call.cost === "number" && call.cost > 0 ? call.cost : undefined,
		};
	});
}

// Pi labels a script's items for the model: "==> text 1/2 <==" lines and a <console_output> block.
const OUTPUT_LABEL_LINES = /^(?:==> text \d+\/\d+ <==|<\/?console_output>)(?:\n|$)/gm;

/** What the script printed, without pi's "Script completed / Wall time / Output:" header and labels. */
export function codemodeOutput(result: any): string {
	const content = Array.isArray(result?.content) ? result.content : [];
	const header = content[0]?.type === "text" && /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/.test(content[0].text);
	return resultText({ content: header ? content.slice(1) : content }).replace(OUTPUT_LABEL_LINES, "").trim();
}

export function formatCallDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

// --- Popular packages --------------------------------------------------------------------------

const status = (value: unknown): string => str(value).replace(/_/g, " ");

function todoCall(args: any): string {
	const id = args?.id === undefined ? "" : `#${args.id}`;
	switch (args?.action) {
		case "create": {
			const tasks = list(args.tasks);
			return tasks.length > 0 ? `Add ${plural(tasks.length, "task")}` : `Add ${oneLine(str(args.subject))}`.trim();
		}
		case "update": return [id, status(args.status)].filter(Boolean).join(" → ");
		case "delete": return `Delete ${id}`.trim();
		case "get": return id;
		default: return status(args?.action);
	}
}

function subagentCall(args: any): string {
	const background = args?.async === true ? " (background)" : "";
	const tasks = list(args?.tasks);
	if (tasks.length > 0) return `${plural(tasks.length, "agent")}: ${tasks.map((task) => str(task.agent) || "agent").join(", ")}${background}`;
	const text = [str(args?.agent), oneLine(str(args?.task))].filter(Boolean).join(" · ");
	return text ? `${text}${background}` : "";
}

/** Header text for a known package's tool, or undefined to use the generic one. */
export function packageCallSummary(name: string, args: any): string | undefined {
	switch (name) {
		case "ask_user_question": return list(args?.questions).map((question) => oneLine(str(question.header) || str(question.question))).filter(Boolean).join(" · ");
		case "todo": return todoCall(args);
		case "subagent": return subagentCall(args) || undefined;
		default: return undefined;
	}
}

function askRows(args: any, details: any): DetailRow[] | undefined {
	if (details.error || !Array.isArray(details.answers)) return undefined;
	if (details.cancelled) return [{ text: "No answer" }];
	const questions = list(args?.questions);
	return list(details.answers).map((answer) => {
		const question = questions[Number(answer.questionIndex)] ?? {};
		const picks = [...(Array.isArray(answer.selected) ? answer.selected : []), answer.answer].map(str).filter(Boolean);
		return {
			label: details.answers.length > 1 ? oneLine(str(question.header)) || undefined : undefined,
			text: oneLine(picks.join(", ").replace(/\s*\(Recommended\)/g, "")) || "No answer",
			note: oneLine(str(answer.notes)) || undefined,
			body: str(answer.question) || str(question.question) || undefined,
		};
	});
}

const TODO_GLYPHS: Record<string, string> = { pending: "○", in_progress: "◐", completed: "●", deleted: "⊘" };

function todoRows(args: any, details: any, expanded: boolean): DetailRow[] | undefined {
	if (details.error || !Array.isArray(details.tasks)) return undefined;
	const tasks = list(details.tasks);
	const row = (task: any): DetailRow => ({
		text: `${TODO_GLYPHS[task.status] ?? "○"} ${oneLine(str(task.subject))}`,
		note: task.status === "in_progress" ? oneLine(str(task.activeForm)) || undefined : undefined,
	});
	switch (args?.action) {
		case "create": {
			const added = Math.max(1, list(args.tasks).length);
			return tasks.slice(-added).map(row);
		}
		case "get":
		case "update": {
			const task = tasks.find((candidate) => String(candidate.id) === String(args.id));
			return task ? [row(task)] : undefined;
		}
		case "list": {
			const shown = tasks.filter((task) => task.status !== "deleted");
			if (expanded && shown.length > 0) return shown.map(row);
			const count = (name: string) => shown.filter((task) => task.status === name).length;
			const parts = [["in_progress", "in progress"], ["completed", "done"]]
				.map(([name, label]) => (count(name) ? `${count(name)} ${label}` : "")).filter(Boolean);
			return [{ text: plural(shown.length, "task"), note: parts.join(" · ") || undefined }];
		}
		default: return undefined;
	}
}

function subagentStats(result: any): string {
	const progress = record(result.progress ?? result.progressSummary);
	const tools = Number(progress.toolCount);
	const tokens = Number(progress.tokens);
	const ms = Number(progress.durationMs);
	return [
		tools > 0 ? plural(tools, "tool use") : "",
		tokens > 0 ? (tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k tokens` : `${tokens} tokens`) : "",
		ms > 0 ? formatCallDuration(ms) : "",
	].filter(Boolean).join(" · ");
}

function subagentRows(result: any, details: any): DetailRow[] | undefined {
	const results = list(details.results);
	if (results.length === 0) {
		const id = str(details.asyncId);
		return id ? [{ text: "Running in background", note: id }] : undefined;
	}
	return results.map((child) => {
		const progress = record(child.progress);
		const state: DetailStatus = progress.status === "running" || progress.status === "pending" ? "running"
			: child.interrupted || child.stopped ? "cancelled"
			: child.exitCode === 0 || child.detached ? "ok" : "error";
		const tool = [str(progress.currentTool), oneLine(str(progress.currentToolArgs))].filter(Boolean).join(" ");
		const text = state === "running" ? tool || "thinking…"
			: state === "cancelled" ? "Stopped"
			: child.detached ? "Running in background"
			: state === "error" ? oneLine(str(child.error)).slice(0, 200) || "Failed" : "Done";
		return { status: state, label: str(child.agent) || "agent", text, note: subagentStats(child) || undefined };
	});
}

function backgroundTaskRows(details: any): DetailRow[] | undefined {
	const task = record(details.task);
	if (!str(task.id)) return undefined;
	return [{ text: "Started", note: [task.id, str(task.outputPath)].filter(Boolean).join(" · ") }];
}

/** Result rows for a known package's tool, or undefined to use the generic rendering. */
export function packageResultRows(name: string, args: any, result: any, expanded: boolean): DetailRow[] | undefined {
	const details = record(result?.details);
	const rows = name === "ask_user_question" ? askRows(args, details)
		: name === "todo" ? todoRows(args, details, expanded)
		: name === "subagent" ? subagentRows(result, details)
		: name === "bg_run" ? backgroundTaskRows(details)
		: undefined;
	return rows && rows.length > 0 ? rows : undefined;
}

/** How many things one call stands for in a group's sentence ("launched 3 agents"). */
export function packageCallCount(name: string, args: any): number {
	const items = name === "subagent" ? args?.tasks : name === "ask_user_question" ? args?.questions : undefined;
	return Array.isArray(items) && items.length > 0 ? items.length : 1;
}
