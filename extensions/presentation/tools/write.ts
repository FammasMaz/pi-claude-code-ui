import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";
import type { BundledLanguage } from "shiki";

import { countDiffHunks, parseDiff, savedDiffBudget, type ParsedDiff } from "../../diff/lines";
import type { WriteDetails, WriteRecord } from "../../execution/write-record";
import { requestedArguments } from "../../host/base-tools";
import { blockMark, layoutMark, linkedPath, shortPath } from "../ansi";
import { diffBlock, diffSummaryWithMeta, expandedShares, isDrawable, lang } from "../diff-view";
import { offerDiffs } from "../diff-window";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	callHeader, hasOwnArg, lineCountLabel, renderOutput, resultRenderer, shouldRevealCallArgs, stableCallSummary, withBranch,
	withFinalBranchBlock, type RowRenderers,
} from "../tool-row";
import { argText } from "./summaries";
import { parseReadOutput } from "./tool-output";
import { diffCollapsedLimit } from "../../session/scope";

function lineCount(text: unknown): number {
	if (typeof text !== "string" || !text) return 0;
	let count = 1;
	// A line break at the very end starts no other line.
	for (let at = text.indexOf("\n"); at !== -1 && at < text.length - 1; at = text.indexOf("\n", at + 1)) count++;
	return count;
}

/** What a session keeps of a text that it does not have yet: whole lines, no more than a diff may have. */
function firstLines(text: string): string {
	const { lines, chars } = savedDiffBudget();
	if (text.length <= chars && lineCount(text) <= lines) return text;
	const whole = text.slice(0, chars).split("\n").slice(0, -1);
	return whole.slice(0, lines).join("\n");
}

/** The lines that firstLines left out. */
const missingLines = ({ content, lines }: WriteDetails): number => content === undefined || !lines ? 0 : Math.max(0, lines - lineCount(content));

/** A file that was not there before, as a diff. */
function newFileDiff(ctx: RowContext, content: string): ParsedDiff {
	const known = ctx.state._newFile;
	if (known?.content === content) return known.diff;
	const diff = parseDiff("", content);
	ctx.state._newFile = { content, diff };
	return diff;
}

/** Earlier versions read these fields too. What the call itself can tell is not saved again. */
export function describeWrite({ path, content, before }: WriteRecord, toolCallId: string, params: any, ctx: unknown): WriteDetails | undefined {
	const requested = requestedArguments(ctx, toolCallId);
	const changed = {
		...(requested?.path !== params.path && { writtenPath: path }),
		...(requested?.content !== content && { content: firstLines(content) }),
	};
	if (before === null) return { _type: "new", lines: lineCount(content), filePath: params.path, ...changed };
	if (before === undefined) return Object.keys(changed).length > 0 ? { _type: "written", ...("content" in changed && { lines: lineCount(content) }), ...changed } : undefined;
	// The diff holds the text; the header still counts its lines.
	const target = {
		...("writtenPath" in changed && { writtenPath: path }),
		...("content" in changed && { lines: lineCount(content) }),
	};
	if (before === content) return { _type: "noChange", ...target };
	const diff = parseDiff(before, content, savedDiffBudget());
	return { _type: "diff", diff, language: lang(path), ...target };
}

/** What changed in a line, and the diff below it. */
function diffResult(title: string, summary: string, diff: ParsedDiff, language: BundledLanguage | undefined, theme: Theme, ctx: RowContext, unified = false): Text {
	if (diff.lines.length === 0) return makeText(ctx.lastComponent, withBranch(summary, theme));
	offerDiffs(ctx.state, () => [{ title, diff, language, unified }]);
	const limit = ctx.expanded ? expandedShares([diff], ctx)[0] : diffCollapsedLimit();
	return makeText(ctx.lastComponent, withFinalBranchBlock(`${summary}\n${blockMark(0)}`, theme), [diffBlock(diff, language, limit, ctx, unified)]);
}

const pathOf = (args: any): string => argText(args?.path ?? args?.file_path);

export const writeRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		// What was written, and whether it is new, only the result knows; the file itself may have changed since.
		const written = ctx.state._writeResult, path = written?.writtenPath ?? pathOf(args);
		const describe = () => {
			const name = linkedPath(ctx.cwd ?? cwd, path);
			if (!written && !shouldRevealCallArgs(ctx)) return name;
			const lines = written?.lines ?? lineCount(written?.content ?? args?.content);
			return `${name} ${theme.fg("muted", `(${lineCountLabel(lines)})`)}`;
		};
		const summary = written ? describe()
			: stableCallSummary(ctx, "_callSummary", describe, shouldRevealCallArgs(ctx) || (!!path && hasOwnArg(args, "content")));
		return makeText(ctx.lastComponent, callHeader(written?._type === "new" ? "Create" : "Write", summary, theme, ctx));
	},
	renderResult: resultRenderer((result, expanded, theme, ctx) => {
		const details: WriteDetails = result.details ?? {};
		const name = shortPath(ctx.cwd ?? cwd, details.writtenPath ?? pathOf(ctx.args));
		if (details._type === "noChange") return makeText(ctx.lastComponent, withBranch(theme.fg("muted", "✓ no changes"), theme));
		if (details._type === "diff" && isDrawable(details.diff)) {
			const { diff, language = lang(name) } = details;
			const layout = diff.lines.length > 0 ? layoutMark(0) : "";
			return diffResult(`Write ${name}`, diffSummaryWithMeta(diff.added, diff.removed, countDiffHunks(diff), layout, diff), diff, language, theme, ctx);
		}
		if (details._type === "new") {
			const content = details.content ?? (typeof ctx.args?.content === "string" ? ctx.args.content : "");
			const diff = newFileDiff(ctx, content), omitted = missingLines(details), added = diff.added + omitted;
			const summary = added === 0 ? theme.fg("muted", "new file") : diffSummaryWithMeta(added, 0, countDiffHunks(diff), "new file", { omitted });
			return diffResult(`Create ${name}`, summary, diff, lang(details.writtenPath ?? details.filePath ?? ""), theme, ctx, true);
		}
		// Nothing is known about the previous file, so the text is not shown as added.
		const { lines } = parseReadOutput(argText(details.content ?? ctx.args?.content), undefined, undefined), missing = missingLines(details);
		const notice = missing ? `${lineCountLabel(missing)} not saved` : undefined;
		return renderOutput("preview", theme.fg("success", "Written"), lines, notice, expanded, theme, ctx, (line) => theme.fg("dim", line || " "));
	}),
});
