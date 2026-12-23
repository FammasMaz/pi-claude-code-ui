import { plainText, withoutColors } from "../ansi";

/** What Pi's text results say about themselves. Notes to the model are kept apart from the output. */
interface ToolOutput {
	lines: string[];
	/** Pi's closing "[… limit reached …]" or "[… Use offset=N to continue.]" line. */
	notice?: string;
	limited: boolean;
}

const NOTHING_FOUND = new Set(["No matches found", "No files found matching pattern", "(empty directory)"]);

function splitNotice(text: string, pattern: RegExp): [string, string?] {
	const match = pattern.exec(text);
	return match ? [text.slice(0, match.index), match[0].trim()] : [text];
}

export function parseReadOutput(text: string, args: any, details: any): ToolOutput {
	const limited = details?.truncation?.truncated === true;
	// Not even one line fitted; the text only says so.
	if (details?.truncation?.firstLineExceedsLimit) return { lines: [], notice: text, limited };
	// Only a cut or ranged read ends with the notice; elsewhere such a line is file content.
	const [body, notice] = limited || args?.limit !== undefined
		? splitNotice(text, /\n\n\[[^\n]* Use offset=\d+ to continue\.[^\n]*\]$/)
		: [text];
	if (args?.limit === 0 && body === "") return { lines: [], notice, limited };
	const lines = body.split("\n");
	// A full read keeps the file's final newline; a cut/ranged read already dropped the `\n\n` before its notice,
	// so a trailing empty string there is a real blank line at the end of the range.
	if (!notice && lines.at(-1) === "") lines.pop();
	return { lines, notice, limited };
}

/** Grep, Find and Ls. `empty` is the tool's own empty-result sentinel so one tool never swallows another's file name. */
export function parseListOutput(text: string, details: any, empty?: string): ToolOutput {
	const limited = !!(details?.truncation?.truncated || details?.matchLimitReached || details?.resultLimitReached || details?.entryLimitReached);
	const [body, notice] = limited || details?.linesTruncated ? splitNotice(text, /\n\n\[[^\n]+\]$/) : [text];
	const trimmed = withoutColors(body).trim();
	const isEmpty = empty ? trimmed === empty : NOTHING_FOUND.has(trimmed);
	return { lines: isEmpty ? [] : body.split("\n").filter(line => line.trim()), notice, limited };
}

/**
 * Pi writes a match as `path:12: text` and its context as `path-11- text`.
 * Undefined when a line is neither: another tool's format cannot be counted.
 * `allowContext`: false when the grep call did not request context lines.
 */
export function countMatches(lines: string[], allowContext = true): number | undefined {
	const plainLines = lines.map(withoutColors);
	if (!allowContext) {
		for (const plain of plainLines) if (!/:\d+:(?: |$)/.test(plain)) return undefined;
		return plainLines.length;
	}
	const matchLinesByPath = new Map<string, Set<number>>();
	const recordMatch = (path: string, num: number) => {
		let nums = matchLinesByPath.get(path);
		if (!nums) matchLinesByPath.set(path, nums = new Set());
		nums.add(num);
	};
	const parsed: Array<{ firstKind: ":" | "-"; firstPrefix: string; firstNum: number; laterMatch?: { path: string; num: number }; allContextCandidates: Array<{ path: string; num: number }> }> = [];
	for (const plain of plainLines) {
		const mark = /([:-])(\d+)\1(?= |$)/.exec(plain);
		if (!mark) return undefined;
		const firstKind = mark[1] as ":" | "-";
		const firstPrefix = plain.slice(0, mark.index);
		const firstNum = Number(mark[2]);
		let laterMatch: { path: string; num: number } | undefined;
		const allContextCandidates: Array<{ path: string; num: number }> = [];
		if (firstKind === ":") {
			recordMatch(firstPrefix, firstNum);
		} else {
			for (const m of plain.matchAll(/-(\d+)-(?= |$)/g)) {
				allContextCandidates.push({ path: plain.slice(0, m.index!), num: Number(m[1]) });
			}
			const colon = /:(\d+):(?= |$)/.exec(plain);
			if (colon) laterMatch = { path: plain.slice(0, colon.index), num: Number(colon[1]) };
		}
		parsed.push({ firstKind, firstPrefix, firstNum, laterMatch, allContextCandidates });
	}
	// Pass 2: record paths of match lines whose filename contains `-N- ` (e.g. `file-1- foo:2: hit`) when not already context.
	const isContextForKnownMatch = (candidates: Array<{ path: string; num: number }>) =>
		candidates.some(({ path, num }) => {
			const nums = matchLinesByPath.get(path);
			// A file cannot have both a match and a context line at the exact same line number.
			return !!nums && !nums.has(num);
		});
	for (const item of parsed) {
		if (item.firstKind === "-" && item.laterMatch && !isContextForKnownMatch(item.allContextCandidates)) {
			recordMatch(item.laterMatch.path, item.laterMatch.num);
		}
	}
	let matches = 0;
	for (const item of parsed) {
		if (item.firstKind === ":" || (item.laterMatch && !isContextForKnownMatch(item.allContextCandidates))) matches++;
	}
	return matches;
}

export interface NestedCall {
	name: string;
	args: string;
	status: string;
	durationMs?: number;
	error?: string;
	cost?: number;
}

const CODEMODE_HEADER = /^Script (?:completed|failed)\nWall time ([\d.]+) seconds\nOutput:\n$/;
/** Lines with which Pi tells the model what the script returned and what it logged. */
const CODEMODE_LABELS = /^(?:==> text \d+\/\d+ <==|<\/?console_output>)(?:\n|$)/gm;

interface CodemodeOutput {
	calls: NestedCall[];
	/** All the script printed, without Pi's labels and the header that repeats its status and time. */
	output: string;
	/** The first line that is the script's own, or why it failed. */
	headline?: string;
	/** Lines the script printed, those that Pi cut included. */
	lineCount: number;
	fullOutputPath?: string;
}

/** The time codemode writes into its result, for rows restored from history. */
export function codemodeWallTime(content: any): number | undefined {
	const seconds = CODEMODE_HEADER.exec(content?.[0]?.text ?? "")?.[1];
	return seconds === undefined ? undefined : Number(seconds) * 1000;
}

const CALL_STATUSES = new Set(["ok", "error", "running", "cancelled"]);

/** Another version of Pi may have saved it. */
function nestedCall({ name, args, status, durationMs, error, cost }: any): NestedCall {
	return {
		name, args,
		status: CALL_STATUSES.has(status) ? status : "ok",
		durationMs: typeof durationMs === "number" ? durationMs : undefined,
		error: typeof error === "string" ? error : undefined,
		cost: typeof cost === "number" ? cost : undefined,
	};
}

export function parseCodemodeOutput(content: any, details: any, isError: boolean): CodemodeOutput {
	const calls = (Array.isArray(details?.calls) ? details.calls : []).filter((call: any) => typeof call?.name === "string").map(nestedCall);
	const texts = (Array.isArray(content) ? content : []).filter(block => typeof block?.text === "string").map(block => block.text);
	const ran = CODEMODE_HEADER.test(texts[0] ?? "");
	if (ran) texts.shift();
	let output = plainText(texts.join("\n"));
	if (ran) output = output.replace(CODEMODE_LABELS, "");
	output = output.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
	const fullOutputPath = typeof details?.fullOutputPath === "string" && details.fullOutputPath ? details.fullOutputPath : undefined;
	if (fullOutputPath) output = output.replace(`\n\n[Full output: ${fullOutputPath} (read with offset/limit)]`, "").trimEnd();

	const cut = /^Warning: truncated output [^\n]*\nTotal output lines: (\d+)\n/.exec(output);
	const lines = (cut ? output.slice(cut[0].length) : output).split("\n").filter(line => line.trim());
	let headline: string | undefined = lines.find(line => !/^\[Image (?:saved to|\()/.test(line)) ?? lines[0];
	if (isError && ran) {
		const at = lines.lastIndexOf("Script error:");
		headline = at === -1 ? undefined : lines[at + 1];
	}
	return { calls, output, headline: headline?.trim(), lineCount: cut ? Number(cut[1]) : lines.length, fullOutputPath };
}

/** What a web_search of pi-web-access found, a failed query among several included. */
export function describeSources(details: any): string | undefined {
	const { totalResults, queryCount, successfulQueries } = details ?? {};
	if (![totalResults, queryCount, successfulQueries].every(Number.isInteger)) return undefined;
	const sources = `${totalResults} source${totalResults === 1 ? "" : "s"}`;
	if (queryCount < 2) return sources;
	return `${sources} from ${successfulQueries === queryCount ? queryCount : `${successfulQueries} of ${queryCount}`} queries`;
}
