import { basename } from "node:path";

import { toolDisplayName } from "../shared/tool-names";

/** The first line, without an ellipsis: the working line already ends in "…". */
function clip(text: string, max: number): string {
	const line = text.split("\n")[0]?.trim() ?? "";
	return line.length > max ? line.slice(0, max).replace(/[\ud800-\udbff]$/, "").trimEnd() : line;
}

/** What a running tool is doing: "Running npm test", "Reading stats.py". */
export function describeToolActivity(name: string, args: any): string {
	const str = (...keys: string[]): string => {
		for (const key of keys) {
			const value = args?.[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
		return "";
	};
	const file = basename(str("path", "file_path"));
	switch (name) {
		case "bash":
		case "powershell":
			return `Running ${clip(str("command"), 50) || "a shell command"}`;
		case "read":
			return `Reading ${file || "a file"}`;
		case "edit":
			return `Editing ${file || "a file"}`;
		case "write":
			return `Writing ${file || "a file"}`;
		case "grep":
		case "find": {
			const pattern = clip(str("pattern"), 40);
			return pattern ? `Searching for ${pattern}` : "Searching";
		}
		case "ls":
			return `Listing ${str("path") || "."}`;
		case "Agent": {
			const description = clip(str("description"), 50);
			return description ? `Waiting for agent: ${description}` : "Waiting for an agent";
		}
		case "ask_user_question":
		case "questionnaire":
		case "question":
			return "Waiting for your answer";
		default:
			return `Running ${toolDisplayName(name)}`;
	}
}
