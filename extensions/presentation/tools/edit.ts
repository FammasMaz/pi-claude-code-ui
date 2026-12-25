import type { Theme } from "@earendil-works/pi-coding-agent";

import {
	countDiffHunks, drawnDiffBudget, getEditOperations, getFirstChangedNewLine, offsetParsedDiff, parseApplyPatchUpdateDiff, parseDiff,
	unnumberedDiff, type ParsedDiff,
} from "../../diff/lines";
import { editKey, locateInPatch, normalizeToLf, type EditOperation, type SavedEditPreview } from "../../diff/locate";
import { blockMark, linkedPath, shortPath } from "../ansi";
import { diffBlock, diffSummaryWithMeta, formatLineMeta, lang, shownChanges, summarizeDiff } from "../diff-view";
import { offerDiffs } from "../diff-window";
import type { RowContext } from "../row-state";
import { makeText, type TextBlock } from "../text";
import {
	clearBlinkTimer, getTextContent, hasOwnArg, liveLineCountTrailing, renderFailedOutput, runningPreviewBlock, setToolStatus,
	shouldRevealCallArgs, stableCallSummary, syncToolCallStatus, toolHeader, toolOutputDetailHint, toolStatusDot,
	withBranch, type RowRenderers,
} from "../tool-row";
import { argText } from "./summaries";
import { configs } from "../../session/config";

export type EditView = {
	path: string;
	diffs: ParsedDiff[];
	/** Where each diff starts, 0 when unknown. */
	lines: number[];
};

/** What Pi, or recordEdits, saved with a finished edit. */
export type EditDetails = {
	preview?: SavedEditPreview[] | null;
	patch?: string;
	executed?: { path: string; edits: EditOperation[] };
	/** Saved by versions that registered the tool. */
	editLine?: number;
};

/** Whether one from a session file is: its numbers go to the terminal as they are. */
const isPlace = (place: SavedEditPreview | null): boolean => !!place && (place.oldText === undefined || typeof place.oldText === "string")
	&& [place.oldLine, place.newLine].every((line) => Number.isInteger(line) && line > 0 && line < 1e8);

/**
 * The changes an edit row shows, from what is saved and never from the file, which has changed since. Before the
 * result they are the ones asked for, at the lines previewEdits found. null means that it looked and did not find them.
 */
function editView(ctx: RowContext): EditView | undefined {
	const state = ctx.state;
	const finished = state._editResult;
	if (!ctx.argsComplete && !finished) return undefined;
	if (state._editView && state._editSource?.args === ctx.args && state._editSource?.finished === finished) return state._editView;
	const args = finished?.executed ?? ctx.args;
	const operations = getEditOperations(args);
	const path = argText(args?.path ?? args?.file_path);
	const patch = typeof finished?.patch === "string" ? finished.patch : "", hunks = patch.indexOf("\n@@");
	let saved: SavedEditPreview[] | null | undefined;
	if (!finished) {
		const preview = state._editPreview ??= configs().scope.getStore()?.config.edits?.get(ctx.toolCallId);
		// Another extension may still have changed the message.
		if (preview?.key === editKey({ path, edits: operations })) saved = preview.lines;
	}
	else if (!ctx.isError) saved = finished.preview !== undefined ? finished.preview : locateInPatch(patch, operations);
	const budget = drawnDiffBudget();
	let diffs: ParsedDiff[];
	let numbered = true;
	if (Array.isArray(saved) && saved.length > 0 && saved.length === operations.length && saved.every(isPlace)) {
		diffs = operations.map((edit, i) => {
			const { oldLine, newLine, oldText } = saved[i];
			return offsetParsedDiff(parseDiff(oldText ?? normalizeToLf(edit.oldText), normalizeToLf(edit.newText), budget), oldLine - 1, newLine - 1);
		});
	} else if (finished && !ctx.isError && finished.preview !== null && hunks >= 0) {
		// Something else may have run, or the text reaches too far: Pi's patch is what really changed.
		diffs = [parseApplyPatchUpdateDiff(patch.slice(hunks + 1).replace(/\n+$/, "").split("\n"))];
	} else {
		numbered = false;
		diffs = operations.map((edit) => unnumberedDiff(parseDiff(normalizeToLf(edit.oldText), normalizeToLf(edit.newText), budget)));
	}
	const view = { path, diffs, lines: diffs.map((diff) => numbered ? getFirstChangedNewLine(diff) : 0) };
	state._editSource = { args: ctx.args, finished };
	return state._editView = view;
}

/** The changes under the header, as text and the diffs it refers to. */
function editBody(ctx: RowContext, theme: Theme, { path, diffs, lines }: EditView): [text: string, blocks: TextBlock[]] {
	const language = lang(path);
	const summary = summarizeDiff(diffs.reduce((sum, diff) => sum + diff.added, 0), diffs.reduce((sum, diff) => sum + diff.removed, 0), diffs.some((diff) => diff.approximate));
	const name = shortPath(ctx.cwd ?? process.cwd(), path);
	offerDiffs(ctx.state, () => diffs.map((diff, i) => ({ title: `Edit ${name}${diffs.length > 1 ? ` (${i + 1}/${diffs.length})` : ""}`, diff, language })));
	const shown = shownChanges(diffs.map((diff) => ({ diff })), ctx);
	const blocks = shown.map(({ diff, limit }) => diffBlock(diff, language, limit, theme, ctx));
	if (diffs.length === 1) return [`${summary}${formatLineMeta(lines[0], theme)}\n${blockMark(0)}`, blocks];
	const sections = shown.map((_, i) => `Edit ${i + 1}/${diffs.length}${formatLineMeta(lines[i], theme)}\n${blockMark(i)}`);
	const more = diffs.length - shown.length;
	const suffix = more > 0 ? `\n${theme.fg("muted", `… ${more} more edit blocks${toolOutputDetailHint(false)}`)}` : "";
	return [`${diffs.length} edits ${summary}\n\n${sections.join("\n\n")}${suffix}`, blocks];
}

export const editRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		const view = editView(ctx);
		const fp = argText(view?.path ?? args?.path ?? (args as any)?.file_path);
		const describe = () => {
			const count = view ? view.diffs.length : shouldRevealCallArgs(ctx) ? getEditOperations(args).length : 0;
			const name = linkedPath(ctx.cwd ?? cwd, fp);
			return count > 1 ? `${name} ${theme.fg("muted", `(${count} edits)`)}` : name;
		};
		const summary = view ? describe() : stableCallSummary(ctx, "_callSummary", describe, shouldRevealCallArgs(ctx) || (!!fp && hasOwnArg(args, "edits")));
		syncToolCallStatus(ctx);
		const hdr = toolHeader("Edit", summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme));
		if (!view?.diffs.length) return makeText(ctx.lastComponent, hdr);
		const [body, blocks] = editBody(ctx, theme, view);
		return makeText(ctx.lastComponent, `${hdr}\n${withBranch(body, theme, true)}`, blocks);
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		if (isPartial) {
			return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		}
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		if (ctx.isError) return renderFailedOutput(getTextContent(result), expanded, theme, ctx);
		const view = editView(ctx);
		if (!view || view.diffs.length === 0) return makeText(ctx.lastComponent, withBranch(theme.fg("success", "Applied"), theme));
		const total = (count: (diff: ParsedDiff) => number) => view.diffs.reduce((sum, diff) => sum + count(diff), 0);
		const summary = diffSummaryWithMeta(total((diff) => diff.added), total((diff) => diff.removed), total(countDiffHunks), "", { approximate: view.diffs.some((diff) => diff.approximate) || undefined });
		if (view.diffs.length === 1) {
			return makeText(ctx.lastComponent, withBranch(`${summary}${formatLineMeta(view.lines[0] || ((result.details as EditDetails | undefined)?.editLine ?? 0), theme)}`, theme));
		}
		return makeText(ctx.lastComponent, withBranch(`${view.diffs.length} edits ${summary} ${theme.fg("muted", `(${total((diff) => diff.lines.length)} diff lines)`)}`, theme));
	},
});
