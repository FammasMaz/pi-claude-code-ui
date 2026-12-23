const AGENT_FAMILY_TOOL_NAMES = new Set(["Agent", "Agents", "get_subagent_result", "steer_subagent", "subagent"]);

export function isAgentFamilyToolName(name: unknown): boolean {
	return typeof name === "string" && AGENT_FAMILY_TOOL_NAMES.has(name);
}

export function getToolName(tool: any): string {
	return typeof tool?.toolName === "string" && tool.toolName ? tool.toolName : "tool";
}

/** Drawn by this plugin even if they come with a whole row of their own, so that they look like all others. */
export const ALWAYS_DRAWN_TOOL_NAMES = new Set([
	"webfetch",
	"question",
	"questionnaire",
	"context_tag",
	"context_log",
	"context_checkout",
	"annotate",
	"web_search",
	"code_search",
	"fetch_content",
	"get_search_content",
	"alpha_search",
	"alpha_get_paper",
	"alpha_ask_paper",
	"alpha_annotate_paper",
	"alpha_list_annotations",
	"alpha_read_code",
	"Skill",
	"EnterPlanMode",
	"ExitPlanMode",
	"Agent",
	"get_subagent_result",
	"steer_subagent",
	"subagent",
	"ask_user_question",
	"todo",
	"bg_run",
	"TaskCreate",
	"TaskList",
	"TaskGet",
	"TaskUpdate",
	"TaskOutput",
	"TaskStop",
	"TaskExecute",
	// Magic Context.
	"ctx_search",
	"ctx_memory",
	"ctx_note",
	"ctx_expand",
	"ctx_reduce",
	"todowrite",
]);

function humanizeToolName(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.replace(/^bg /, "background ")
		.replace(/\b\w/g, (char) => char.toUpperCase());
}

export function isMcpToolName(name: string): boolean {
	return name === "mcp" || /^mcp[_:-]/i.test(name) || /[_:-]mcp[_:-]/i.test(name);
}

// Direct MCP tools are registered as `mcp__<server>__<tool>`; their args are the
// tool's own args, not the gateway's `{ tool, server, ... }`.
export function parseNamespacedMcpToolName(name: string): { server: string; tool: string } | undefined {
	const match = /^mcp__(.+?)__(.+)$/.exec(name);
	return match ? { server: match[1], tool: match[2] } : undefined;
}

export function toolDisplayName(name: string): string {
	if (name === "powershell") return "PS>";
	const own = parseNamespacedMcpToolName(name)?.tool ?? name;
	// Not a tool: a function that codemode gives its scripts, such as models.classify.
	return own.includes(".") ? own : humanizeToolName(own);
}

export function genericToolLabel(name: string): string {
	return isMcpToolName(name) ? "MCP" : humanizeToolName(name);
}
