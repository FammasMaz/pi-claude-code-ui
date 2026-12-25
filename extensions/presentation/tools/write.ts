import type { BundledLanguage } from "shiki";

import { countDiffHunks, parseDiff, savedDiffBudget, type ParsedDiff } from "../../diff/lines";
import type { WriteRecord } from "../../execution/write-record";
import { requestedArguments } from "../../host/base-tools";
import { blockMark, layoutMark, linkedPath, shortPath } from "../ansi";
import { diffBlock, diffSummaryWithMeta, expandedShares, isDrawable, lang } from "../diff-view";
import { offerDiffs } from "../diff-window";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	clearBlinkTimer, getTextContent, hasOwnArg, lineCountLabel, liveLineCountTrailing, renderFailedOutput, renderOutput, runningPreviewBlock, setToolStatus,
	shouldRevealCallArgs, stableCallSummary, syncToolCallStatus, toolHeader, toolStatusDot, withBranch,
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
	return text.slice(0, chars).split("\n").slice(0, -1).slice(0, lines).join("\n");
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

/** What describeWrite saved with a finished write, maybe in an earlier version. */
export type WriteDetails = {
	_type?: string;
	filePath?: string;
	writtenPath?: string;
	content?: string;
	lines?: number;
	diff?: ParsedDiff;
	language?: BundledLanguage;
};

/** The fields are read by earlier versions too; new ones are saved only when the call itself cannot tell. */
export const describeWrite = ({ path, content, before }: WriteRecord, toolCallId: string, params: any, ctx: unknown) => {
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
};

export const writeRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		// What was written, and whether it is new, only the result knows; the file itself may have changed since.
		const written = ctx.state._writeResult;
		const fp = written?.writtenPath ?? argText(args?.path ?? (args as any)?.file_path);
		const revealSummary = shouldRevealCallArgs(ctx) || (!!fp && hasOwnArg(args, "content"));
		syncToolCallStatus(ctx);
		const label = written?._type === "new" ? "Create" : "Write";
		const describe = () => {
			const base = linkedPath(ctx.cwd ?? cwd, fp);
			return written || shouldRevealCallArgs(ctx) ? `${base} ${theme.fg("muted", `(${lineCountLabel(written?.lines ?? lineCount(written?.content ?? args?.content))})`)}` : base;
		};
		const summary = written ? describe() : stableCallSummary(ctx, "_callSummary", describe, revealSummary);
		const hdr = toolHeader(label, summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme));
		return makeText(ctx.lastComponent, hdr);
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		if (isPartial) {
			return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		}
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		if (ctx.isError) return renderFailedOutput(getTextContent(result), expanded, theme, ctx);
		const d: WriteDetails = result.details ?? {};
		const name = () => shortPath(ctx.cwd ?? cwd, d.writtenPath ?? argText(ctx.args?.path ?? (ctx.args as any)?.file_path));
		if (d._type === "diff" && isDrawable(d.diff)) {
			const { diff, language = lang(name()) } = d;
			if (diff.lines.length === 0) return makeText(ctx.lastComponent, withBranch(diffSummaryWithMeta(diff.added, diff.removed, 0, "", diff), theme));
			const summary = diffSummaryWithMeta(diff.added, diff.removed, countDiffHunks(diff), layoutMark(0), diff);
			offerDiffs(ctx.state, () => [{ title: `Write ${name()}`, diff, language }]);
			const block = diffBlock(diff, language, ctx.expanded ? expandedShares([diff], ctx)[0] : diffCollapsedLimit(), theme, ctx);
			return makeText(ctx.lastComponent, withFinalBranchBlock(`${summary}\n${blockMark(0)}`, theme), [block]);
		}
		if (d._type === "noChange") return makeText(ctx.lastComponent, withBranch(theme.fg("muted", "✓ no changes"), theme));
		if (d._type === "new") {
			const content = d.content ?? (typeof ctx.args?.content === "string" ? ctx.args.content : "");
			const diff = newFileDiff(ctx, content), omitted = missingLines(d);
			const summary = diff.added + omitted === 0 ? theme.fg("muted", "new file") : diffSummaryWithMeta(diff.added + omitted, 0, countDiffHunks(diff), "new file", { omitted });
			if (diff.lines.length === 0) return makeText(ctx.lastComponent, withBranch(summary, theme));
			const language = lang(d.writtenPath ?? d.filePath ?? "");
			offerDiffs(ctx.state, () => [{ title: `Create ${name()}`, diff, language, unified: true }]);
			const block = diffBlock(diff, language, ctx.expanded ? expandedShares([diff], ctx)[0] : diffCollapsedLimit(), theme, ctx, true);
			return makeText(ctx.lastComponent, withFinalBranchBlock(`${summary}\n${blockMark(0)}`, theme), [block]);
		}
		// Nothing is known about the previous file, so the text is not shown as added.
		const { lines } = parseReadOutput(argText(d.content ?? ctx.args?.content), undefined, undefined), missing = missingLines(d);
		return renderOutput("summary", theme.fg("success", "Written"), lines, missing ? `${lineCountLabel(missing)} not saved` : undefined, expanded, theme, ctx, (line) => theme.fg("dim", line || " "));
	},
});
