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
	callHeader, hasOwnArg, resultRenderer, shouldRevealCallArgs, stableCallSummary, toolOutputDetailHint, withBranch, type RowRenderers,
} from "../tool-row";
import { argText } from "./summaries";
import { currentConfig } from "../../session/config";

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

/** Whether this from a session file can be drawn. Its line numbers go to the terminal as they are. */
function isPlace(place: SavedEditPreview | null): boolean {
	const isLine = (line: unknown) => Number.isInteger(line) && (line as number) > 0 && (line as number) < 1e8;
	return !!place && isLine(place.oldLine) && isLine(place.newLine) && ["undefined", "string"].includes(typeof place.oldText);
}

/**
 * The changes an edit row shows, from what is saved and never from the file, which has changed since. Before the
 * result they are the ones asked for, at the lines previewEdits found.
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
		const preview = state._editPreview ??= currentConfig()?.edits?.get(ctx.toolCallId);
		// Another extension may still have changed the message.
		if (preview?.key === editKey({ path, edits: operations })) saved = preview.lines;
	} else if (!ctx.isError) saved = finished.preview;
	if (!Array.isArray(saved) || saved.length !== operations.length || !saved.every(isPlace)) saved = undefined;
	// The lines may have moved since they were found: an edit of the same file can come first.
	if (finished && !ctx.isError && hunks >= 0) saved = locateInPatch(patch, operations, saved);
	const budget = drawnDiffBudget();
	let diffs: ParsedDiff[];
	let numbered = true;
	if (saved?.length) {
		diffs = operations.map((edit, i) => {
			const { oldLine, newLine, oldText } = saved[i];
			return offsetParsedDiff(parseDiff(oldText ?? normalizeToLf(edit.oldText), normalizeToLf(edit.newText), budget), oldLine - 1, newLine - 1);
		});
	} else if (finished && !ctx.isError && hunks >= 0) {
		// Pi changed more than the edits say, something else ran, or the text reaches too far: the patch is what really changed.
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
	const blocks = shown.map(({ diff, limit }) => diffBlock(diff, language, limit, ctx));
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
		const header = callHeader("Edit", summary, theme, ctx);
		if (!view?.diffs.length) return makeText(ctx.lastComponent, header);
		const [body, blocks] = editBody(ctx, theme, view);
		return makeText(ctx.lastComponent, `${header}\n${withBranch(body, theme, true)}`, blocks);
	},
	renderResult: resultRenderer((result, _expanded, theme, ctx) => {
		const { diffs = [], lines = [] } = editView(ctx) ?? {};
		if (diffs.length === 0) return makeText(ctx.lastComponent, withBranch(theme.fg("success", "Applied"), theme));
		const total = (count: (diff: ParsedDiff) => number) => diffs.reduce((sum, diff) => sum + count(diff), 0);
		const approximate = diffs.some((diff) => diff.approximate) || undefined;
		const summary = diffSummaryWithMeta(total((diff) => diff.added), total((diff) => diff.removed), total(countDiffHunks), "", { approximate });
		if (diffs.length > 1) {
			const size = theme.fg("muted", `(${total((diff) => diff.lines.length)} diff lines)`);
			return makeText(ctx.lastComponent, withBranch(`${diffs.length} edits ${summary} ${size}`, theme));
		}
		const line = lines[0] || ((result.details as EditDetails | undefined)?.editLine ?? 0);
		return makeText(ctx.lastComponent, withBranch(`${summary}${formatLineMeta(line, theme)}`, theme));
	}),
});
