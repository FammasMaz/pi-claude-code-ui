import type { BundledLanguage } from "shiki";

import { countDiffHunks, parseApplyPatchUpdateDiff, parseDiff, type ParsedDiff } from "../../diff/lines";
import { blockMark, linkedPath, shortPath, stripAnsi, TRANSPARENT_RESET, withoutControls } from "../ansi";
import { diffBlock, diffSummaryWithMeta, formatLineMeta, lang, shownChanges, summarizeDiff } from "../diff-view";
import { offerDiffs } from "../diff-window";
import { palette } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	callHeader, resultRenderer, stableCallSummary, toolOutputDetailHint, withBranch, type RowRenderers,
} from "../tool-row";
import { summarizeToolCall } from "./summaries";

/** As it was sent: the diffs show control characters. */
const patchTextOf = (args: any): string => ([args?.patchText, args?.patch_text].find((text) => typeof text === "string" && text.trim()) ?? "").trim();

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
		const path = withoutControls(header[2]).trim();
		index++;

		let moveTo: string | undefined;
		const body: string[] = [];
		while (index < lines.length && !fileHeader.test(lines[index]) && !endHeader.test(lines[index])) {
			if (lines[index].startsWith("*** Move to: ")) {
				moveTo = withoutControls(lines[index].slice("*** Move to: ".length)).trim();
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

function applyPatchPreview(args: any, cwd: string, ctx: RowContext): ApplyPatchPreview | undefined {
	const text = patchTextOf(args);
	if (!text) return undefined;
	// Its texts have colors.
	const { epoch } = palette(), known = ctx.state._applyPatch;
	if (known?.text === text && known.epoch === epoch) return known.preview;
	try {
		const preview = parseApplyPatchPreview(text, (path) => shortPath(ctx.cwd ?? cwd, path));
		ctx.state._applyPatch = { text, epoch, preview };
		return preview;
	} catch {
		return undefined;
	}
}

export const applyPatchRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		const summary = stableCallSummary(ctx, "_callSummary", () => summarizeToolCall("apply_patch", args, theme, (path) => linkedPath(ctx.cwd ?? cwd, path)));
		const header = callHeader("Apply Patch", summary, theme, ctx);
		const preview = ctx.argsComplete || ctx.state._editResult ? applyPatchPreview(args, cwd, ctx) : undefined;
		if (!preview?.changes.length) return makeText(ctx.lastComponent, header);

		const { changes } = preview;
		offerDiffs(ctx.state, () => changes.map((change) => ({ title: stripAnsi(describeApplyPatchChange(change)), diff: change.diff, language: change.language })));
		const shown = shownChanges(changes, ctx);
		const blocks = shown.map(({ diff, language, limit }) => diffBlock(diff, language, limit, ctx));
		const sections = shown.map((change, i) =>
			`${describeApplyPatchChange(change)} ${change.summary}${formatLineMeta(change.line, theme)}${change.diff.lines.length ? `\n${blockMark(i)}` : ""}`);
		const more = changes.length - shown.length;
		const suffix = more > 0 ? `\n${theme.fg("muted", `… ${more} more file patches${toolOutputDetailHint(false)}`)}` : "";
		const body = changes.length === 1 ? sections[0] : `${changes.length} files ${preview.summary}\n\n${sections.join("\n\n")}${suffix}`;
		return makeText(ctx.lastComponent, `${header}\n${withBranch(body, theme, true)}`, blocks);
	},
	renderResult: resultRenderer((_result, _expanded, theme, ctx) => {
		const applied = theme.fg("success", "Applied"), preview = applyPatchPreview(ctx.args, cwd, ctx);
		if (!preview?.changes.length) return makeText(ctx.lastComponent, withBranch(applied, theme));

		const { changes, totalAdded, totalRemoved, totalHunks, totalLines } = preview;
		if (changes.length === 1) {
			const [{ diff, hunks, kind, displayPath, line }] = changes;
			const summary = diffSummaryWithMeta(diff.added, diff.removed, hunks, kind === "add" ? "new file" : kind === "delete" ? "delete" : "");
			return makeText(ctx.lastComponent, withBranch(`${applied} ${theme.fg("muted", displayPath)} ${summary}${formatLineMeta(line, theme)}`, theme));
		}
		const summary = diffSummaryWithMeta(totalAdded, totalRemoved, totalHunks, "");
		const size = totalLines ? ` ${theme.fg("muted", `(${totalLines} diff lines)`)}` : "";
		return makeText(ctx.lastComponent, withBranch(`${applied} ${changes.length} files ${summary}${size}`, theme));
	}, "Apply patch failed"),
});
