import type { Theme } from "@earendil-works/pi-coding-agent";

import { shortPath, singleLine, trimOldestEntries, withoutControls } from "../ansi";
import { buildBashCommandPresentation, type BashCommandPresentation } from "./bash-command";
import { packageCallSummary } from "./packages";
import { getToolName, isMcpToolName, parseNamespacedMcpToolName, toolDisplayName } from "../../shared/tool-names";

// Plain-sentence summaries for several calls ("Read 2 files, ran 1 shell command").
// Verbs: [done, running, one, many].
const CALL_VERBS: Record<string, [string, string, string, string]> = {
	read: ["read", "reading", "file", "files"],
	bash: ["ran", "running", "shell command", "shell commands"],
	codemode: ["ran", "running", "script", "scripts"],
	grep: ["searched", "searching", "pattern", "patterns"],
	find: ["searched", "searching", "pattern", "patterns"],
	ls: ["listed", "listing", "directory", "directories"],
	Agent: ["launched", "launching", "agent", "agents"],
	ask_user_question: ["asked", "asking", "question", "questions"],
};
// grep and find both count as searches, bash and powershell as shell commands.
const CALL_VERB_KEY: Record<string, string> = { find: "grep", powershell: "bash", subagent: "Agent" };

/**
 * "Read 2 files, ran 1 shell command, called Ctx Reduce" (or the running form). `count` is how many agents or questions
 * one call stands for; 0 when it is about something else.
 */
export function callSentence(calls: { name: string; count?: number }[], running: boolean): string {
	const counts = new Map<string, number>();
	const called = new Map<string, number>();
	for (const { name, count = 1 } of calls) {
		const key = CALL_VERB_KEY[name] ?? name;
		if (count > 0 && Object.hasOwn(CALL_VERBS, key)) {
			counts.set(key, (counts.get(key) ?? 0) + count);
		} else {
			if (!counts.has("call")) counts.set("call", 0);
			const label = singleLine(toolDisplayName(name));
			called.set(label, (called.get(label) ?? 0) + 1);
		}
	}
	const parts = [...counts].map(([key, count]) => {
		if (key === "call") {
			const labels = [...called].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join(", ");
			return `${running ? "calling" : "called"} ${labels}`;
		}
		const [done, active, one, many] = CALL_VERBS[key];
		return `${running ? active : done} ${count} ${count === 1 ? one : many}`;
	});
	const text = parts.join(", ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What the model sent: not always the text that the tool asks for. */
export const argText = (value: unknown): string => typeof value === "string" ? withoutControls(value) : value === undefined || value === null ? "" : JSON.stringify(value);

/** "(offset=20, limit=10)", or "" for a whole file. */
export function readRange(args: any): string {
	const parts = ["offset", "limit"].filter((key) => args?.[key]).map((key) => `${key}=${argText(args[key])}`);
	return parts.length > 0 ? `(${parts.join(", ")})` : "";
}

export function getToolArgSummary(tool: any): string {
	const args = tool?.args ?? {}, cwd = tool?.cwd ?? process.cwd();
	const name = getToolName(tool), path = argText(args.path);
	if (name === "read") return [shortPath(cwd, path), readRange(args)].filter(Boolean).join(" ");
	if (name === "bash") return cachedBashPresentation(argText(args.command)).headline;
	if (name === "powershell") return powershellPresentation(argText(args.command)).headline;
	if (name === "grep" || name === "find") return `"${summarizeText(argText(args.pattern), 40)}"${path ? ` in ${path}` : ""}`;
	if (name === "ls") return shortPath(cwd, path || ".");
	if (parseNamespacedMcpToolName(name)) return summarizeDirectMcpArgs(args);
	return packageCallSummary(name, args) ?? summarizeUnknownToolArgs(args);
}

/**
 * Summary for a tool without its own case: its most telling string argument, or the
 * first one it has. Empty when there is none; never the tool's name, which the row
 * already shows as its label ("Ctx Reduce Ctx Reduce").
 */
function summarizeUnknownToolArgs(args: any): string {
	const known = getStringArg(args, "path", "file_path", "url", "query", "name", "subject", "tool", "description", "prompt");
	return known ? summarizeText(known, 72) : summarizeDirectMcpArgs(args);
}

// Bash rows parse their command on every redraw (blink ticks, hover, resize, group
// sentences). What is parsed depends on the command text alone, so keep the newest results.
export const BASH_PARSE_CACHE_LIMIT = 256;
const BASH_PRESENTATION_CACHE = new Map<string, BashCommandPresentation>();

export function cachedBashPresentation(command: string): BashCommandPresentation {
	const hit = BASH_PRESENTATION_CACHE.get(command);
	if (hit) return hit;
	const presentation = buildBashCommandPresentation(command);
	BASH_PRESENTATION_CACHE.set(command, presentation);
	trimOldestEntries(BASH_PRESENTATION_CACHE, BASH_PARSE_CACHE_LIMIT);
	return presentation;
}

/** Bash's rules for finding the telling line do not apply. */
export function powershellPresentation(command: string): BashCommandPresentation {
	const presentation = buildBashCommandPresentation(command);
	const { sourceLines, sourceLineCount } = presentation;
	const first = summarizeText(sourceLines.find((line) => line.trim())?.trim() ?? "command", 180);
	return { ...presentation, headline: sourceLineCount > 1 ? `${first} · ${sourceLineCount} lines` : first };
}

export function summarizeText(text: string, max = 60): string {
	const oneLine = text.replace(/\n/g, " ").trim();
	if (oneLine.length <= max) return oneLine;
	// Not in the middle of an emoji.
	return `${oneLine.slice(0, Math.max(0, max - 3)).replace(/[\ud800-\udbff]$/, "")}...`;
}

/** Either argument may still be on its way. */
export function searchSummary(args: any): string {
	const pattern = argText(args?.pattern), path = argText(args?.path);
	return [pattern && `"${summarizeText(pattern, 40)}"`, path && `in ${path}`].filter(Boolean).join(" ");
}

export function getStringArg(args: any, ...keys: string[]): string {
	for (const key of keys) {
		const value = args?.[key];
		if (typeof value === "string" && value.trim()) return withoutControls(value).trim();
	}
	return "";
}

function getStringArrayArg(args: any, ...keys: string[]): string[] {
	for (const key of keys) {
		const value = args?.[key];
		if (!Array.isArray(value)) continue;
		const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
		if (items.length > 0) return items.map(withoutControls);
	}
	return [];
}

function extractApplyPatchFiles(patchText: string): string[] {
	if (!patchText) return [];
	const files = new Set<string>();
	for (const match of patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
		const filePath = match[1]?.trim();
		if (filePath) files.add(filePath);
	}
	return [...files];
}

const DIRECT_MCP_SUMMARY_KEYS = [
	"description", "subject", "title", "query", "path", "file_path", "url", "command", "name",
	"agent_id", "agentId", "taskId", "task_id", "threadId", "drop", "target", "message", "prompt", "task",
] as const;

function summarizeArgValue(value: unknown): string {
	if (typeof value === "string") return withoutControls(value).trim();
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number")) return withoutControls(value.join(", "));
	return "";
}

function summarizeDirectMcpArgs(args: any): string {
	if (!args || typeof args !== "object") return "";
	for (const key of DIRECT_MCP_SUMMARY_KEYS) {
		const value = summarizeArgValue(args[key]);
		if (value) return summarizeText(value, 72);
	}
	for (const [key, raw] of Object.entries(args)) {
		const value = summarizeArgValue(raw);
		if (value) return summarizeText(`${key}: ${value}`, 72);
	}
	return "";
}

function summarizeMcpToolCall(name: string, args: any, theme: Theme): string {
	const direct = parseNamespacedMcpToolName(name);
	if (direct) {
		const detail = summarizeDirectMcpArgs(args);
		return `${direct.server}:${direct.tool}${detail ? ` ${theme.fg("muted", detail)}` : ""}`;
	}
	const tool = getStringArg(args, "tool"), server = getStringArg(args, "server");
	if (tool) return server ? `${server}:${tool}` : tool;
	const connect = getStringArg(args, "connect");
	if (connect) return `connect ${connect}`;
	const search = getStringArg(args, "search", "describe", "server", "action");
	if (search) return summarizeText(search, 72);
	return theme.fg("muted", "status");
}

/** `sp` shortens a path. */
export function summarizeToolCall(name: string, args: any, theme: Theme, sp: (path: string) => string): string {
	if (isMcpToolName(name)) return summarizeMcpToolCall(name, args, theme);
	switch (name) {
		case "apply_patch": {
			const patchText = getStringArg(args, "patchText", "patch_text");
			const files = extractApplyPatchFiles(patchText);
			if (files.length === 0) return theme.fg("muted", "patch");
			if (files.length === 1) return sp(files[0]);
			return `${sp(files[0])} ${theme.fg("muted", `(+${files.length - 1} files)`)}`;
		}
		case "webfetch":
			return getStringArg(args, "url") || theme.fg("muted", "fetch page");
		case "fetch_content": {
			const url = getStringArg(args, "url");
			if (url) return url;
			const urls = getStringArrayArg(args, "urls");
			if (urls.length === 0) return theme.fg("muted", "fetch content");
			if (urls.length === 1) return urls[0];
			return `${urls[0]} ${theme.fg("muted", `(+${urls.length - 1} urls)`)}`;
		}
		case "get_search_content":
			return getStringArg(args, "responseId", "response_id") || theme.fg("muted", "load cached content");
		case "web_search": {
			const query = getStringArg(args, "query");
			if (query) return summarizeText(query, 72);
			const queries = getStringArrayArg(args, "queries");
			if (queries.length === 0) return theme.fg("muted", "search web");
			if (queries.length === 1) return summarizeText(queries[0], 72);
			return `${summarizeText(queries[0], 48)} ${theme.fg("muted", `(+${queries.length - 1} queries)`)}`;
		}
		case "code_search":
			return summarizeText(getStringArg(args, "query") || "search code", 72);
		case "question":
			return summarizeText(getStringArg(args, "question") || "ask user", 72);
		case "questionnaire": {
			const questions = Array.isArray(args?.questions) ? args.questions.length : 0;
			return questions > 0 ? `${questions} questions` : theme.fg("muted", "questionnaire");
		}
		case "context_tag":
			return getStringArg(args, "name") || theme.fg("muted", "save point");
		case "context_log":
			return theme.fg("muted", "history");
		case "context_checkout":
			return getStringArg(args, "target") || theme.fg("muted", "checkout context");
		case "annotate":
			return getStringArg(args, "url") || theme.fg("muted", "current tab");
		case "alpha_search":
			return summarizeText(getStringArg(args, "query") || "search papers", 72);
		case "alpha_get_paper":
		case "alpha_ask_paper":
		case "alpha_annotate_paper":
			return getStringArg(args, "paper") || theme.fg("muted", "paper");
		case "alpha_read_code":
			return getStringArg(args, "githubUrl", "github_url") || theme.fg("muted", "repository");
		case "Skill":
			return getStringArg(args, "name") || theme.fg("muted", "run skill");
		case "EnterPlanMode":
			return theme.fg("muted", "enable read-only planning");
		case "ExitPlanMode":
			return theme.fg("muted", "present plan");
		case "Agent": {
			const description = summarizeText(getStringArg(args, "description", "prompt") || "launch agent", 72);
			const type = getStringArg(args, "subagent_type");
			return type ? `${description} ${theme.fg("muted", `(${type})`)}` : description;
		}
		case "get_subagent_result":
			return getStringArg(args, "agent_id") || theme.fg("muted", "agent result");
		case "steer_subagent":
			return getStringArg(args, "agent_id") || theme.fg("muted", "steer agent");
		case "TaskCreate":
			return summarizeText(getStringArg(args, "subject") || "create task", 72);
		case "TaskList":
			return theme.fg("muted", "task list");
		case "TaskGet":
		case "TaskUpdate":
			return getStringArg(args, "taskId", "task_id") || theme.fg("muted", "task");
		case "TaskOutput":
		case "TaskStop":
			return getStringArg(args, "task_id", "taskId") || theme.fg("muted", "background task");
		case "TaskExecute": {
			const taskIds = getStringArrayArg(args, "task_ids", "taskIds");
			if (taskIds.length === 0) return theme.fg("muted", "start tasks");
			return taskIds.length === 1 ? taskIds[0] : `${taskIds[0]} ${theme.fg("muted", `(+${taskIds.length - 1} tasks)`)}`;
		}
		default: {
			const summary = packageCallSummary(name, args);
			return summary ? summarizeText(summary, 100) : summarizeUnknownToolArgs(args);
		}
	}
}
