import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";
import type { BundledLanguage } from "shiki";

import { countDiffHunks, parseApplyPatchUpdateDiff, parseDiff, type ParsedDiff } from "../../diff/lines";
import { blockMark, linkedPath, shortPath, stripAnsi, TRANSPARENT_RESET } from "../ansi";
import { diffBlock, diffSummaryWithMeta, formatLineMeta, lang, shownChanges, summarizeDiff } from "../diff-view";
import { offerDiffs } from "../diff-window";
import { palette } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	clearBlinkTimer, getTextContent, liveLineCountTrailing, renderFailedOutput, runningPreviewBlock, setToolStatus,
	stableCallSummary, syncToolCallStatus, toolHeader, toolOutputDetailHint, toolStatusDot, withBranch,
} from "../tool-row";
import { getStringArg, summarizeOpenAiToolCall } from "./summaries";

interface ApplyPatchChangePreview {
	kind: "add" | "update" | "delete";
	path: string;
	displayPath: string;
	moveTo?: string;
	diff: ParsedDiff;
	language: BundledLanguage | undefined;
	hunks: number;
	summary: string;
	line: number;
}

export interface ApplyPatchPreview {
	changes: ApplyPatchChangePreview[];
	totalAdded: number;
	totalRemoved: number;
	totalHunks: number;
	totalLines: number;
	summary: string;
}

function getApplyPatchLine(diff: ParsedDiff, kind: ApplyPatchChangePreview["kind"]): number {
	if (kind === "add") {
		return diff.lines.find((line) => line.type === "add" && line.newNum !== null)?.newNum ?? 1;
	}
	if (kind === "delete") {
		return diff.lines.find((line) => line.type === "del" && line.oldNum !== null)?.oldNum ?? 1;
	}
	for (const line of diff.lines) {
		if (line.type === "add" && line.newNum !== null) return line.newNum;
		if (line.type === "del" && line.oldNum !== null) return line.oldNum;
	}
	return 0;
}

function stripPatchLinePrefix(line: string, prefix: "+" | "-"): string {
	return line.startsWith(prefix) ? line.slice(1) : line;
}

function parseApplyPatchPreview(patchText: string, sp: (path: string) => string): ApplyPatchPreview {
	const normalized = patchText.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	const changes: ApplyPatchChangePreview[] = [];
	let index = 0;

	const fileHeader = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
	const endHeader = /^\*\*\* End Patch$/;

	while (index < lines.length) {
		const line = lines[index];
		if (!line || line === "*** Begin Patch") {
			index++;
			continue;
		}
		if (endHeader.test(line)) break;
		const header = line.match(fileHeader);
		if (!header) {
			index++;
			continue;
		}

		const kind = header[1].toLowerCase() as ApplyPatchChangePreview["kind"];
		const path = header[2].trim();
		index++;

		let moveTo: string | undefined;
		const body: string[] = [];
		while (index < lines.length && !fileHeader.test(lines[index]) && !endHeader.test(lines[index])) {
			if (lines[index].startsWith("*** Move to: ")) {
				moveTo = lines[index].slice("*** Move to: ".length).trim();
				index++;
				continue;
			}
			body.push(lines[index]);
			index++;
		}

		const displayPath = moveTo ? `${sp(path)} ${palette().BORDER_COLOR}→${TRANSPARENT_RESET} ${sp(moveTo)}` : sp(path);
		const diff = kind === "add"
			? parseDiff("", body.map((entry) => stripPatchLinePrefix(entry, "+")).join("\n"))
			: kind === "delete"
				? parseDiff(body.map((entry) => stripPatchLinePrefix(entry, "-")).join("\n"), "")
				: parseApplyPatchUpdateDiff(body);
		changes.push({
			kind,
			path,
			displayPath,
			moveTo,
			diff,
			language: lang(moveTo || path),
			hunks: countDiffHunks(diff),
			summary: summarizeDiff(diff.added, diff.removed),
			line: getApplyPatchLine(diff, kind),
		});
	}

	const totalAdded = changes.reduce((sum, change) => sum + change.diff.added, 0);
	const totalRemoved = changes.reduce((sum, change) => sum + change.diff.removed, 0);
	const totalHunks = changes.reduce((sum, change) => sum + change.hunks, 0);
	const totalLines = changes.reduce((sum, change) => sum + change.diff.lines.length, 0);
	return {
		changes,
		totalAdded,
		totalRemoved,
		totalHunks,
		totalLines,
		summary: summarizeDiff(totalAdded, totalRemoved),
	};
}

function describeApplyPatchChange(change: ApplyPatchChangePreview): string {
	if (change.moveTo) return `Rename ${change.displayPath}`;
	if (change.kind === "add") return `Create ${change.displayPath}`;
	if (change.kind === "delete") return `Delete ${change.displayPath}`;
	return `Update ${change.displayPath}`;
}

function formatApplyPatchLine(change: ApplyPatchChangePreview, theme: Theme): string {
	return formatLineMeta(change.line, theme);
}

function getCachedApplyPatchPreview(patchText: string, sp: (path: string) => string, ctx: RowContext): ApplyPatchPreview | null {
	if (!patchText) return null;
	// Its texts have colors.
	const { epoch } = palette();
	const known = ctx.state?._applyPatch;
	if (known?.text === patchText && known.epoch === epoch) return known.preview;
	try {
		const preview = parseApplyPatchPreview(patchText, sp);
		if (ctx.state) ctx.state._applyPatch = { text: patchText, epoch, preview };
		return preview;
	} catch {
		return null;
	}
}

export function renderApplyPatchCall(args: any, theme: Theme, ctx: RowContext, sp: (path: string) => string): Text {
	syncToolCallStatus(ctx);
	const patchText = getStringArg(args, "patchText", "patch_text");
	const summary = stableCallSummary(ctx, "_callSummary", () => summarizeOpenAiToolCall("apply_patch", args, theme, (path) => linkedPath(ctx.cwd ?? process.cwd(), path)));
	const hdr = toolHeader("Apply Patch", summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme));

	if (!ctx.argsComplete && !ctx.state._editResult) return makeText(ctx.lastComponent, hdr);
	const preview = getCachedApplyPatchPreview(patchText, sp, ctx);
	if (!preview || preview.changes.length === 0) return makeText(ctx.lastComponent, hdr);

	const { changes } = preview;
	offerDiffs(ctx.state, () => changes.map((change) => ({ title: stripAnsi(describeApplyPatchChange(change)), diff: change.diff, language: change.language })));
	const shown = shownChanges(changes, ctx);
	const blocks = shown.map(({ diff, language, limit }) => diffBlock(diff, language, limit, theme, ctx));
	const sections = shown.map((change, i) => `${describeApplyPatchChange(change)} ${change.summary}${formatApplyPatchLine(change, theme)}${change.diff.lines.length ? `\n${blockMark(i)}` : ""}`);
	const more = changes.length - shown.length;
	const suffix = more > 0 ? `\n${theme.fg("muted", `… ${more} more file patches${toolOutputDetailHint(false)}`)}` : "";
	const body = changes.length === 1 ? sections[0] : `${changes.length} files ${preview.summary}\n\n${sections.join("\n\n")}${suffix}`;
	return makeText(ctx.lastComponent, `${hdr}\n${withBranch(body, theme, true)}`, blocks);
}

export function renderApplyPatchResult(result: any, isPartial: boolean, theme: Theme, ctx: RowContext): Text {
	if (isPartial) {
		return makeText(ctx.lastComponent, runningPreviewBlock(result, !!ctx?.expanded, theme, ctx));
	}
	clearBlinkTimer(ctx);
	setToolStatus(ctx, ctx.isError ? "error" : "success");

	if (ctx.isError) return renderFailedOutput(getTextContent(result).trim() || "Apply patch failed", !!ctx.expanded, theme, ctx);

	const preview = getCachedApplyPatchPreview(getStringArg(ctx.args, "patchText", "patch_text"), (path) => shortPath(ctx.cwd ?? process.cwd(), path), ctx);
	if (!preview || preview.changes.length === 0) return makeText(ctx.lastComponent, withBranch(theme.fg("success", "Applied"), theme));

	const { changes, totalAdded, totalRemoved, totalHunks, totalLines } = preview;
	if (changes.length === 1) {
		const [{ diff, hunks, kind, displayPath, line }] = changes;
		const summary = diffSummaryWithMeta(diff.added, diff.removed, hunks, kind === "add" ? "new file" : kind === "delete" ? "delete" : "");
		return makeText(ctx.lastComponent, withBranch(`${theme.fg("success", "Applied")} ${theme.fg("muted", displayPath)} ${summary}${formatLineMeta(line, theme)}`, theme));
	}

	const summary = diffSummaryWithMeta(totalAdded, totalRemoved, totalHunks, "");
	return makeText(ctx.lastComponent, withBranch(`${theme.fg("success", "Applied")} ${changes.length} files ${summary}${totalLines ? ` ${theme.fg("muted", `(${totalLines} diff lines)`)}` : ""}`, theme));
}
