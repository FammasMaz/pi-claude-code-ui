import type { BashToolDetails, Theme } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";

import { cleanIntentLabel, localIntentFor } from "../../bash-intent";
import { countDiffHunks, savedDiffs } from "../../diff/lines";
import type { BashFileChange, BashFileEditRecord, BashRecordDetails } from "../../execution/bash-record";
import { blockMark, CLIP_MARK, layoutMark, linkedPath, shortPath, trimOldestEntries, withoutControls, WRAP_MARK } from "../ansi";
import { redrawFor } from "../components";
import { diffBlock, diffSummaryWithMeta, expandedShares, isDrawable, lang } from "../diff-view";
import { offerDiffs } from "../diff-window";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	buildPreviewText, callTimeTrailing, collectNonEmptyLines, finishStatus, getShellOutput, lineCountLabel, runningPreviewBlock,
	stableCallSummary, syncCallTime, syncToolCallStatus, toolHeader, toolOutputDetailHint, toolStatusDot, withBranch,
	withClippedBranch, withFinalBranchBlock, type RowRenderers,
} from "../tool-row";
import { buildBashCommandPresentation, buildBashPreview, describeBashSource, type BashCommandPresentation } from "./bash-command";
import { formatRtkRewrite, rtkRewriteOf, type RtkRewrite } from "./rtk";
import { argText, BASH_PARSE_CACHE_LIMIT, cachedBashPresentation, powershellPresentation } from "./summaries";
import { currentConfig, viewConfig, type SessionConfig } from "../../session/config";
import {
	bashCollapsedLimit, bashCommandPreviewLimit, bashIntentMode, bashOutputMode, diffCollapsedLimit,
	expandedPreviewLimit, liveToolPreviewEnabled, liveToolPreviewLimit,
} from "../../session/scope";
import { changesNamedFiles, detectBashFileEdit, resolveBashEditPath, type BashFileEdit } from "../../shared/bash-file-edit";
import { getToolName } from "../../shared/tool-names";

const BASH_FILE_EDIT_CACHE = new Map<string, BashFileEdit | null>();

function cachedBashFileEdit(command: string): BashFileEdit | undefined {
	const hit = BASH_FILE_EDIT_CACHE.get(command);
	if (hit !== undefined) return hit ?? undefined;
	const fileEdit = detectBashFileEdit(command);
	BASH_FILE_EDIT_CACHE.set(command, fileEdit ?? null);
	trimOldestEntries(BASH_FILE_EDIT_CACHE, BASH_PARSE_CACHE_LIMIT);
	return fileEdit;
}

function validFileEditRecords(records: unknown): BashFileEditRecord[] {
	return Array.isArray(records)
		? records.filter((record): record is BashFileEditRecord => !!record && typeof record === "object" && typeof (record as any).path === "string" && (record as any).path.length > 0)
		: [];
}

function validUnknownPaths(paths: unknown): string[] {
	return Array.isArray(paths)
		? paths.filter((path): path is string => typeof path === "string" && path.length > 0)
		: [];
}

/**
 * The files a bash row changes. Once it has succeeded its result decides, whatever the environment or parser is by then.
 * A blocked or cancelled command keeps the row it had.
 */
function bashRowFileEdit(command: unknown, finished: BashRecordDetails | undefined, isError: boolean, config: SessionConfig | undefined): BashFileEdit | undefined {
	const edit = typeof command === "string" ? cachedBashFileEdit(command) : undefined;
	const decided = finished && (finished.fileEdits !== undefined || !isError);
	if (decided) {
		if (!Array.isArray(finished.fileEdits)) return undefined;
		if (edit) return edit;
		const records = validFileEditRecords(finished.fileEdits);
		const unknown = validUnknownPaths(finished.fileEditsUnknown);
		const paths = [...records.map((record) => record.path), ...unknown];
		if (paths.length === 0) return undefined;
		const allCreated = records.length > 0 && unknown.length === 0 && records.every((record) => record.created === true);
		return { kind: allCreated ? "write" : "edit", via: "shell", paths, unlinked: true };
	}
	return edit && changesNamedFiles(edit, config?.plainShell) ? edit : undefined;
}

/** A bash row that only changes files (sed -i, heredoc, ...): drawn like edit/write, never grouped. */
export function isBashFileEditTool(tool: any): boolean {
	if (getToolName(tool) !== "bash") return false;
	const finished = tool.result && !tool.isPartial ? tool.result.details ?? {} : undefined;
	return !!bashRowFileEdit(tool.args?.command, finished, !!tool.result?.isError, viewConfig(tool));
}

function renderBashCommandBlock(presentation: BashCommandPresentation, expanded: boolean, theme: Theme): string {
	const limit = bashCommandPreviewLimit();
	if (!expanded && (limit === 0 || presentation.sourceLineCount < 2)) return "";
	const sourceLimit = expandedPreviewLimit();
	const lines = expanded ? presentation.sourceLines.slice(0, sourceLimit) : buildBashPreview(presentation.sourceLines, limit);
	if (lines.length === 0) return "";
	if (expanded && presentation.sourceLines.length > sourceLimit) {
		lines.push(`... ${presentation.sourceLines.length - sourceLimit} more command lines`);
	}
	const body = lines.map((line) => theme.fg("accent", line || " ")).join("\n");
	// The command itself, not a status line: keep its color.
	return expanded ? withBranch(body, theme, true, false) : withClippedBranch(body, theme, true, false);
}

// ---------------------------------------------------------------------------
// Bash commands that only change files (sed -i, heredocs, ...), drawn as edit/write rows
// ---------------------------------------------------------------------------

export function describeBashEdits(changes: BashFileChange[]): BashFileEditRecord[] {
	const diffs = savedDiffs(changes);
	return changes.map(({ path, target, before }, i) => ({ path, created: before === null, diff: diffs[i], language: lang(target) }));
}

function bashFileEditHeader(edit: BashFileEdit, { fileEdits: rawRecords, fileEditsUnknown }: BashRecordDetails, theme: Theme, cwd: string, prefix: string): string {
	const records = validFileEditRecords(rawRecords), unknown = validUnknownPaths(fileEditsUnknown);
	const created = edit.kind === "write" && records.length > 0 && unknown.length === 0 && records.every((record) => record.created === true);
	const label = edit.kind === "edit" ? "Edit" : created ? "Create" : "Write";
	const rawFirst = withoutControls(edit.paths[0]);
	const first = edit.unlinked ? rawFirst : linkedPath(cwd, withoutControls(resolveBashEditPath(cwd, edit, edit.paths[0])));
	const more = edit.paths.length > 1 ? ` ${theme.fg("muted", `(+${edit.paths.length - 1} files)`)}` : "";
	return `${prefix}${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("muted", `(${edit.via})`)} ${CLIP_MARK}${theme.fg("accent", first)}${more}`;
}

/** Result body for a bash file edit: `status` above the diffs, `note` as a last line. */
function renderBashFileEditResult(edit: BashFileEdit, rawEdits: BashFileEditRecord[], rawUndrawn: string[], theme: Theme, ctx: RowContext, cwd: string, { status, note }: { status?: string; note?: string }): Text {
	const edits = validFileEditRecords(rawEdits), undrawn = validUnknownPaths(rawUndrawn);
	const records = edits.filter(({ diff }) => isDrawable(diff)).map((record) => ({ ...record, language: record.language ?? lang(record.path) }));
	const unknown = [...undrawn, ...edits.filter(({ diff }) => !isDrawable(diff)).map(({ path }) => path)];
	const lead = status ? `${status}\n` : "", tail = note ? `\n${note}` : "";
	if (records.length + unknown.length === 0) {
		const text = `${lead}${theme.fg("muted", "✓ no changes")}${tail}`;
		return makeText(ctx.lastComponent, note ? withFinalBranchBlock(text, theme) : withBranch(text, theme));
	}
	const shown = (path: string) => edit.unlinked ? withoutControls(path) : shortPath(cwd, withoutControls(resolveBashEditPath(cwd, edit, path)));
	const name = (path: string) => theme.fg("accent", shown(path));
	offerDiffs(ctx.state, () => records.map(({ path, diff, language, created }) => ({ title: `${created ? "Create" : "Edit"} ${shown(path)}`, diff, language, unified: created })));
	// The header names the first one, which may be one that stayed as it was.
	const several = edit.paths.length > 1 || records.length + unknown.length > 1;
	const shares = ctx.expanded ? expandedShares(records.map(({ diff }) => diff), ctx) : [];
	const diffs = records.map(({ diff, language, created }, index) => diffBlock(diff, language, ctx.expanded ? shares[index] : diffCollapsedLimit(), ctx, created));
	const sections = records.map(({ path, diff, created }, index) => {
		const hunks = created ? Math.min(1, countDiffHunks(diff)) : countDiffHunks(diff);
		const summary = created && diff.added === 0 && !diff.omitted ? theme.fg("muted", "new file")
			: diffSummaryWithMeta(diff.added, diff.removed, hunks, created ? "new file" : hunks ? layoutMark(index) : "", diff);
		return `${several ? `${name(path)}\n` : ""}${summary}${hunks ? `\n${blockMark(index)}` : ""}`;
	});
	for (const path of unknown) sections.push(`${name(path)} ${theme.fg("muted", "(diff not available)")}`);
	// With several files the first line is a path, not a status line.
	return makeText(ctx.lastComponent, withFinalBranchBlock(lead + sections.join("\n") + tail, theme, !!status || !several), diffs);
}

/** The label for a bash row, from the model's argument or the local model's cache, or "". */
function bashIntentLabel(args: any, ctx: RowContext): string {
	const mode = bashIntentMode();
	if (mode === "model") return cleanIntentLabel(args?.displaySummary);
	if (mode !== "local") return "";
	const command = typeof args?.command === "string" ? args.command : "";
	const label = localIntentFor(command);
	if (label) return label;
	// Always the same function for a row, so that drawing it again does not add another watcher.
	if (ctx.executionStarted) currentConfig()?.intents?.deref()?.watch(command, ctx.state._intentRedraw ??= redrawFor(ctx));
	return "";
}

/** The header of a row that only changes files. The command itself shows when it failed or the row is open. */
function fileEditCall(edit: BashFileEdit, command: string, label: string, finished: BashRecordDetails | undefined, theme: Theme, ctx: RowContext, cwd: string): string {
	const header = bashFileEditHeader(edit, finished ?? {}, theme, ctx.cwd ?? cwd, toolStatusDot(ctx, theme))
		+ (label ? theme.fg("text", ` — ${label}`) : "") + callTimeTrailing(ctx, theme);
	const showCommand = ctx.state._toolStatus === "error" || ctx.expanded;
	const commandBlock = showCommand ? renderBashCommandBlock(cachedBashPresentation(command), ctx.expanded, theme) : "";
	return commandBlock ? `${header}\n${commandBlock}` : header;
}

/** With a label, the row shows it in place of the command; expanding shows the command. */
function commandCall(name: string, presentation: BashCommandPresentation, label: string, settled: boolean, rewritten: boolean, theme: Theme, ctx: RowContext): string {
	const summary = stableCallSummary(ctx, "_bashHeadline", () => presentation.headline);
	const status = ctx.state._toolStatus;
	const showCommand = settled && (status === "pending" || status === "error" || ctx.expanded);
	const commandBlock = showCommand ? renderBashCommandBlock(presentation, ctx.expanded, theme) : "";
	const shown = label || (ctx.expanded && commandBlock ? describeBashSource(presentation) : summary);
	const mark = rewritten ? theme.fg("muted", " (RTK)") : "";
	const header = toolHeader(name, shown + mark, theme, toolStatusDot(ctx, theme), callTimeTrailing(ctx, theme), label ? "text" : "accent")
		.replace(WRAP_MARK, CLIP_MARK);
	return commandBlock ? `${header}\n${commandBlock}` : header;
}

const truncatedMark = (details: BashToolDetails, theme: Theme) => details.truncation?.truncated ? theme.fg("warning", " [truncated]") : "";

/** What Pi says where a command printed nothing, without the line break that a command would print. */
const NO_OUTPUT = "(no output)";

/** How the command ended, and as much of its output as the settings and the row show. */
function finishedOutput(output: string, details: BashToolDetails, rewrite: RtkRewrite | undefined, expanded: boolean, theme: Theme, ctx: RowContext): string {
	const mode = bashOutputMode();
	const preview = expanded || mode === "preview";
	// With a live preview on, the row keeps showing the end of the output; otherwise its first lines.
	const lineLimit = !preview ? 0 : !expanded && liveToolPreviewEnabled() ? liveToolPreviewLimit() : undefined;
	// pi ends a non-zero exit with this line; the label shows the code, so it is not output.
	const printed = output.trimEnd(), lastLine = printed.lastIndexOf("\n") + 1;
	const exit = ctx.isError ? /^\s*Command exited with code (\d+)$/.exec(printed.slice(lastLine)) : null;
	const body = exit ? output.slice(0, lastLine) : output, isSilent = body === (exit ? `${NO_OUTPUT}\n\n` : NO_OUTPUT);
	const nonEmpty = collectNonEmptyLines(isSilent ? "" : body, lineLimit);
	const collapsedLimit = bashCollapsedLimit();
	const showCollapsedPreview = !expanded && preview && lineLimit === undefined && collapsedLimit > 0 && nonEmpty.lines.length > 0;
	const truncatedPreview = showCollapsedPreview && nonEmpty.total > collapsedLimit;
	let text = ctx.isError ? theme.fg("error", exit ? `Exit ${exit[1]}` : "Failed") : theme.fg("success", "Done");
	text += theme.fg("muted", isSilent ? ` ${NO_OUTPUT}` : ` (${lineCountLabel(nonEmpty.total)})`) + truncatedMark(details, theme);
	if (!expanded && mode !== "summary" && nonEmpty.total > 0 && !truncatedPreview) text += toolOutputDetailHint(expanded);
	if (expanded && rewrite) text += `\n${formatRtkRewrite(rewrite, theme)}`;
	if (lineLimit !== undefined && nonEmpty.lines.length > 0) {
		const earlier = nonEmpty.total - nonEmpty.lines.length;
		if (earlier > 0) text += `\n${theme.fg("muted", `... (${earlier} earlier lines)`)}`;
		text += `\n${nonEmpty.lines.map((line) => theme.fg("dim", line)).join("\n")}`;
	} else if ((expanded && !isSilent) || showCollapsedPreview) {
		text += `\n${buildPreviewText(nonEmpty.lines, expanded, theme, collapsedLimit, nonEmpty.total, (line) => theme.fg("dim", line || " "))}`;
	}
	return text;
}

/** Under a diff that stands in for what the command printed. */
const hiddenOutputNote = (output: string, details: BashToolDetails, theme: Theme) =>
	theme.fg("dim", `${lineCountLabel(collectNonEmptyLines(output, 0).total)} of output`) + truncatedMark(details, theme)
	+ (bashOutputMode() === "summary" ? "" : toolOutputDetailHint(false));

// PowerShell shares the look only: no labels, RTK notices or reading of its commands.
export const shellRow = (bash: boolean, cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		syncToolCallStatus(ctx);
		syncCallTime(ctx);
		const rewrite = bash ? rtkRewriteOf(ctx, args) : undefined;
		const command = typeof args?.command === "string" ? args.command : argText(args?.command);
		const finished = ctx.state._bashResult;
		const settled = ctx.argsComplete || ctx.executionStarted || !!finished;
		const fileEdit = bash && settled ? bashRowFileEdit(command, finished, ctx.isError, currentConfig()) : undefined;
		const label = bash ? bashIntentLabel(args, ctx) : "";
		if (fileEdit) return makeText(ctx.lastComponent, fileEditCall(fileEdit, command, label, finished, theme, ctx, cwd));
		// While the arguments still stream every delta is a new command string; cache only settled ones.
		const presentation = !bash ? powershellPresentation(command) : settled ? cachedBashPresentation(command) : buildBashCommandPresentation(command);
		return makeText(ctx.lastComponent, commandCall(bash ? "Bash" : "PS>", presentation, label, settled, !!rewrite, theme, ctx));
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		syncCallTime(ctx, isPartial);
		const rewrite = bash ? rtkRewriteOf(ctx, ctx.args) : undefined;
		if (isPartial) {
			const running = runningPreviewBlock(result, expanded, theme, ctx, getShellOutput);
			const rewritten = expanded && rewrite ? withBranch(formatRtkRewrite(rewrite, theme), theme) : "";
			return makeText(ctx.lastComponent, [running, rewritten].filter(Boolean).join("\n"));
		}
		finishStatus(ctx);
		const output = getShellOutput(result);
		const details: BashToolDetails & BashRecordDetails = result.details ?? {};
		const finished = () => finishedOutput(output, details, rewrite, expanded, theme, ctx);
		const fileEdit = bash ? bashRowFileEdit(ctx.args?.command, details, ctx.isError, currentConfig()) : undefined;
		// A failed command may still have changed its files.
		if (fileEdit && details.fileEdits && (!ctx.isError || details.fileEdits.length > 0)) {
			const printed = output !== NO_OUTPUT && /\S/.test(output);
			const status = ctx.isError || (expanded && printed) ? finished() : undefined;
			const note = status === undefined && printed ? hiddenOutputNote(output, details, theme) : undefined;
			return renderBashFileEditResult(fileEdit, details.fileEdits, details.fileEditsUnknown ?? [], theme, ctx, ctx.cwd ?? cwd, { status, note });
		}
		return makeText(ctx.lastComponent, withBranch(finished(), theme));
	},
});
