import type { BashToolDetails, Theme } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";
import type { BundledLanguage } from "shiki";

import { cleanIntentLabel, localIntentFor } from "../../bash-intent";
import { countDiffHunks, type ParsedDiff } from "../../diff/lines";
import { blockMark, CLIP_MARK, coloredText, layoutMark, linkedPath, shortPath, TRAILING_MARK, trimOldestEntries, WRAP_MARK } from "../ansi";
import { redrawFor } from "../components";
import { diffBlock, diffSummaryWithMeta, expandedShares, isDrawable, lang } from "../diff-view";
import { offerDiffs } from "../diff-window";
import { applyThemePaletteIfNeeded } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	buildPreviewText, clearBlinkTimer, collectNonEmptyLines, lineCountLabel, runningPreviewBlock, setToolStatus,
	stableCallSummary, syncToolCallStatus, toolHeader, toolOutputDetailHint, toolStatusDot, withBranch,
	withClippedBranch, withFinalBranchBlock, type RowRenderers,
} from "../tool-row";
import { buildBashCommandPresentation, buildBashPreview, describeBashSource, formatBashDuration, type BashCommandPresentation } from "./bash-command";
import { BASH_PARSE_CACHE_LIMIT, cachedBashPresentation, powershellPresentation } from "./summaries";
import { configs, viewConfig, type SessionConfig } from "../../session/config";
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

/** What recordBash adds to a finished command's details. */
export type BashRowDetails = {
	/** false: the row must not be read as a file edit. Missing: it was not run by us, or failed before it could tell. */
	fileEdits?: BashFileEditRecord[] | false;
	/** Files that may or may not have changed. */
	fileEditsUnknown?: string[];
};

/**
 * The files a bash row changes. Once it has succeeded its result decides, whatever the environment is by then. A blocked
 * or cancelled command keeps the row it had.
 */
function bashRowFileEdit(command: unknown, finished: BashRowDetails | undefined, isError: boolean, config: SessionConfig | undefined): BashFileEdit | undefined {
	const edit = typeof command === "string" ? cachedBashFileEdit(command) : undefined;
	if (!edit) return undefined;
	const decided = finished && (finished.fileEdits !== undefined || !isError);
	return (decided ? Array.isArray(finished.fileEdits) : changesNamedFiles(edit, config?.plainShell)) ? edit : undefined;
}

/** A bash row that only changes files (sed -i, heredoc, ...): drawn like edit/write, never grouped. */
export function isBashFileEditTool(tool: any): boolean {
	return getToolName(tool) === "bash" && !!bashRowFileEdit(tool.args?.command, tool.isPartial !== true && tool.result ? tool.result.details ?? {} : undefined, tool.result?.isError === true, viewConfig(tool));
}

export function syncBashDuration(ctx: RowContext, isPartial = true): void {
	const state = ctx?.state;
	if (!state) return;
	if (state._toolStatus === "pending" && typeof state._bashStartedAtMs !== "number") {
		state._bashStartedAtMs = Date.now();
		delete state._bashEndedAtMs;
	}
	const startedAt = state._bashStartedAtMs;
	if (typeof startedAt !== "number") return;
	if (!isPartial || ctx?.isError) {
		if (typeof state._bashEndedAtMs !== "number") state._bashEndedAtMs = Date.now();
	}
}

export function bashHeaderTrailing(ctx: RowContext, theme: Theme): string {
	const parts: string[] = [];
	if (ctx?.isPartial === true) {
		const count = ctx?.state?._liveLineCount;
		if (typeof count === "number" && Number.isFinite(count) && count > 0) parts.push(lineCountLabel(count));
	}
	const startedAt = ctx?.state?._bashStartedAtMs;
	// Pi 1.10 saves the time with the result, which a restored row has nothing else to tell it.
	if (typeof ctx?.durationMs === "number") parts.push(formatBashDuration(ctx.durationMs));
	else if (typeof startedAt === "number") {
		const endedAt = ctx?.state?._bashEndedAtMs;
		parts.push(formatBashDuration((typeof endedAt === "number" ? endedAt : Date.now()) - startedAt));
	} else if (typeof ctx?.state?._wallTimeMs === "number") parts.push(formatBashDuration(ctx.state._wallTimeMs));
	return parts.length > 0 ? `${TRAILING_MARK}${theme.fg("muted", parts.join(" · "))}` : "";
}

interface RtkRewriteRecord {
	original: string;
	rewritten: string;
}

const RTK_STATE = Symbol.for("pi-claude-code-ui:rtk:v1");
class RtkState {
	readonly rows = new WeakMap<object, RtkRewriteRecord>();
	readonly originals = new Map<string, string>();
	readonly rewrites = new Map<string, RtkRewriteRecord>();
	readonly pending: RtkRewriteRecord[] = [];

	remember(id: string, record: RtkRewriteRecord): void {
		this.rewrites.set(id, record);
		trimOldestEntries(this.rewrites, RTK_TOOL_RECORD_LIMIT);
	}
}

export function rtkState(config: SessionConfig & { [RTK_STATE]?: RtkState }): RtkState {
	return config[RTK_STATE] ??= new RtkState();
}

const RTK_PENDING_REWRITE_LIMIT = 20;
// Tool ids arrive once per bash call and nothing retires them; keep the newest only.
export const RTK_TOOL_RECORD_LIMIT = 256;

function normalizeRtkCommandPreview(command: string): string {
	return command.replace(/\s+/g, " ").trim();
}

function rtkPreviewMatches(command: string, preview: string): boolean {
	const normalized = normalizeRtkCommandPreview(command);
	const normalizedPreview = normalizeRtkCommandPreview(preview);
	if (!normalized || !normalizedPreview) return false;
	if (normalized === normalizedPreview) return true;
	if (normalizedPreview.endsWith("…")) {
		return normalized.startsWith(normalizedPreview.slice(0, -1));
	}
	return normalized.startsWith(normalizedPreview) || normalizedPreview.startsWith(normalized);
}

export function parseRtkRewriteNotice(message: string): RtkRewriteRecord | undefined {
	const match = message.match(/^RTK rewrite:\s*(.*?)\s*->\s*(.+)$/s);
	if (!match) return undefined;
	const original = match[1]?.trim() ?? "";
	const rewritten = match[2]?.trim() ?? "";
	if (!original || !rewritten) return undefined;
	return { original, rewritten };
}

export function rememberRtkRewrite(state: RtkState, record: RtkRewriteRecord): void {
	const entries = [...state.originals.entries()].reverse();
	const id = entries.find(([, command]) => rtkPreviewMatches(command, record.original))?.[0];
	if (id) return state.remember(id, record);
	state.pending.push(record);
	if (state.pending.length > RTK_PENDING_REWRITE_LIMIT) state.pending.shift();
}

function ensureRtkRewriteForContext(ctx: RowContext, args: any): RtkRewriteRecord | undefined {
	const config = configs().scope.getStore()?.config;
	const id = ctx?.toolCallId;
	if (!config || typeof id !== "string" || !id) return undefined;
	const state = rtkState(config);
	const known = state.rows.get(ctx.state) ?? state.rewrites.get(id);
	if (known) {
		if (ctx.state) state.rows.set(ctx.state, known);
		return known;
	}
	const original = state.originals.get(id);
	const current = typeof args?.command === "string" ? args.command : undefined;
	const index = state.pending.findIndex(record =>
		(original && rtkPreviewMatches(original, record.original)) ||
		(current && (rtkPreviewMatches(current, record.rewritten) || rtkPreviewMatches(current, record.original))));
	let record: RtkRewriteRecord | undefined;
	if (index !== -1) [record] = state.pending.splice(index, 1);
	else if (original && current && normalizeRtkCommandPreview(original) !== normalizeRtkCommandPreview(current)) {
		record = { original, rewritten: current };
	}
	if (record) {
		state.remember(id, record);
		if (ctx.state) state.rows.set(ctx.state, record);
	}
	return record;
}

function formatRtkRewriteDetails(record: RtkRewriteRecord, theme: Theme): string {
	return [
		theme.fg("muted", "RTK rewrite"),
		`${theme.fg("muted", "original :")} ${theme.fg("dim", record.original)}`,
		`${theme.fg("muted", "rewritten:")} ${theme.fg("dim", record.rewritten)}`,
	].join("\n");
}

function renderBashCommandBlock(
	presentation: BashCommandPresentation,
	expanded: boolean,
	theme: Theme,
): string {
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

// ===========================================================================
// Bash commands that only change files (sed -i, heredocs, ...), drawn as edit/write rows
// ===========================================================================

interface BashFileEditRecord {
	/** Path as written in the command. */
	path: string;
	created: boolean;
	diff: ParsedDiff;
	language?: BundledLanguage;
}

function bashFileEditHeader(edit: BashFileEdit, { fileEdits: records, fileEditsUnknown }: BashRowDetails, theme: Theme, cwd: string, prefix: string): string {
	applyThemePaletteIfNeeded(theme);
	const created = edit.kind === "write" && !!records && records.length > 0 && !fileEditsUnknown?.length && records.every((record) => record.created);
	const label = edit.kind === "edit" ? "Edit" : created ? "Create" : "Write";
	const first = linkedPath(cwd, resolveBashEditPath(cwd, edit, edit.paths[0]));
	const more = edit.paths.length > 1 ? ` ${theme.fg("muted", `(+${edit.paths.length - 1} files)`)}` : "";
	return `${prefix}${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("muted", `(${edit.via})`)} ${CLIP_MARK}${theme.fg("accent", first)}${more}`;
}

/** Result body for a bash file edit: `status` above the diffs, `note` as a last line. */
function renderBashFileEditResult(edit: BashFileEdit, edits: BashFileEditRecord[], undrawn: string[], theme: Theme, ctx: RowContext, cwd: string, { status, note }: { status?: string; note?: string }): Text {
	const records = edits.filter(({ diff }) => isDrawable(diff)).map((record) => ({ ...record, language: record.language ?? lang(record.path) }));
	const unknown = [...undrawn, ...edits.filter(({ diff }) => !isDrawable(diff)).map(({ path }) => path)];
	const lead = status ? `${status}\n` : "", tail = note ? `\n${note}` : "";
	if (records.length + unknown.length === 0) {
		const text = `${lead}${theme.fg("muted", "✓ no changes")}${tail}`;
		return makeText(ctx.lastComponent, note ? withFinalBranchBlock(text, theme) : withBranch(text, theme));
	}
	const shown = (path: string) => shortPath(cwd, resolveBashEditPath(cwd, edit, path));
	const name = (path: string) => theme.fg("accent", shown(path));
	offerDiffs(ctx.state, () => records.map(({ path, diff, language, created }) => ({ title: `${created ? "Create" : "Edit"} ${shown(path)}`, diff, language, unified: created })));
	const several = records.length + unknown.length > 1;
	const shares = ctx.expanded ? expandedShares(records.map(({ diff }) => diff), ctx) : [];
	const diffs = records.map(({ diff, language, created }, index) => diffBlock(diff, language, ctx.expanded ? shares[index] : diffCollapsedLimit(), theme, ctx, created));
	const sections = records.map(({ path, diff, created }, index) => {
		const hunks = created ? Math.min(1, countDiffHunks(diff)) : countDiffHunks(diff);
		const summary = diffSummaryWithMeta(diff.added, diff.removed, hunks, created ? "new file" : hunks ? layoutMark(index) : "", diff);
		return `${several ? `${name(path)}\n` : ""}${summary}${hunks ? `\n${blockMark(index)}` : ""}`;
	});
	for (const path of unknown) sections.push(`${name(path)} ${theme.fg("muted", "(diff not available)")}`);
	// With several files the first line is a path, not a status line.
	return makeText(ctx.lastComponent, withFinalBranchBlock(lead + sections.join("\n") + tail, theme, !!status || !several), diffs);
}

/** The label for a bash row, from the model's argument or the local model's cache, or "". */
const bashIntentLabel = (args: any, ctx: RowContext): string => {
	const mode = bashIntentMode();
	if (mode === "model") return cleanIntentLabel(args?.displaySummary);
	if (mode !== "local") return "";
	const command = typeof args?.command === "string" ? args.command : "";
	const label = localIntentFor(command);
	if (label) return label;
	if (ctx?.executionStarted === true) {
		// One callback per row: the watcher set can only deduplicate a stable function, and this
		// runs on every redraw until the label arrives.
		const state = ctx.state;
		const redraw: () => void = state ? (state._intentRedraw ??= redrawFor(ctx)) : redrawFor(ctx);
		configs().scope.getStore()?.config.intents?.deref()?.watch(command, redraw);
	}
	return "";
};

/** The header of a row that only changes files. The command itself shows when it failed or the row is open. */
function fileEditCall(edit: BashFileEdit, command: string, label: string, finished: BashRowDetails | undefined, theme: Theme, ctx: RowContext, cwd: string): string {
	const header = bashFileEditHeader(edit, finished ?? {}, theme, ctx.cwd ?? cwd, toolStatusDot(ctx, theme))
		+ (label ? theme.fg("text", ` — ${label}`) : "") + bashHeaderTrailing(ctx, theme);
	const showCommand = ctx.state._toolStatus === "error" || ctx.expanded === true;
	const commandBlock = showCommand ? renderBashCommandBlock(cachedBashPresentation(command), ctx.expanded === true, theme) : "";
	return commandBlock ? `${header}\n${commandBlock}` : header;
}

/** With a label, the row shows it in place of the command; expanding shows the command. */
function commandCall(name: string, presentation: BashCommandPresentation, label: string, settled: boolean, rewritten: boolean, theme: Theme, ctx: RowContext): string {
	const summary = stableCallSummary(ctx, "_bashHeadline", () => presentation.headline);
	const status = ctx.state._toolStatus;
	const showCommand = settled && (status === "pending" || status === "error" || ctx.expanded === true);
	const commandBlock = showCommand ? renderBashCommandBlock(presentation, ctx.expanded === true, theme) : "";
	const headerSummary = label || (ctx.expanded === true && commandBlock ? describeBashSource(presentation) : summary);
	const header = toolHeader(
		name,
		`${headerSummary}${rewritten ? theme.fg("muted", " (RTK)") : ""}`,
		theme,
		toolStatusDot(ctx, theme),
		bashHeaderTrailing(ctx, theme),
		// A label is a description, not the command: plain text, like the group sentences.
		label ? "text" : "accent",
	).replace(WRAP_MARK, CLIP_MARK);
	return commandBlock ? `${header}\n${commandBlock}` : header;
}

function runningOutput(result: any, output: string, rewrite: RtkRewriteRecord | undefined, expanded: boolean, theme: Theme, ctx: RowContext): string {
	const preview = collectNonEmptyLines(output, expanded ? undefined : liveToolPreviewLimit());
	const running = runningPreviewBlock(result, expanded, theme, ctx, {
		lines: preview.lines,
		totalLineCount: preview.total,
		styleLine: (line) => theme.fg("dim", line),
		tail: true,
	});
	return expanded && rewrite
		? [running, withBranch(formatRtkRewriteDetails(rewrite, theme), theme)].filter(Boolean).join("\n")
		: running;
}

const truncatedMark = (details: BashToolDetails, theme: Theme) => details.truncation?.truncated ? theme.fg("warning", " [truncated]") : "";

/** How the command ended, and as much of its output as the settings and the row show. */
function finishedOutput(output: string, details: BashToolDetails, rewrite: RtkRewriteRecord | undefined, expanded: boolean, theme: Theme, ctx: RowContext): string {
	const mode = bashOutputMode();
	const preview = expanded || mode === "preview";
	// With a live preview on, the row keeps showing the end of the output; otherwise its first lines.
	const lineLimit = !preview ? 0 : !expanded && liveToolPreviewEnabled() ? liveToolPreviewLimit() : undefined;
	// pi ends a non-zero exit with this line; the label shows the code, so it is not output.
	const exit = ctx.isError ? output.match(/\s*Command exited with code (\d+)\s*$/) : null;
	const nonEmpty = collectNonEmptyLines(exit ? output.slice(0, exit.index) : output, lineLimit);
	let text = ctx.isError ? theme.fg("error", exit ? `Exit ${exit[1]}` : "Failed") : theme.fg("success", "Done");
	text += theme.fg("muted", ` (${lineCountLabel(nonEmpty.total)})`) + truncatedMark(details, theme);
	if (!expanded && mode !== "summary" && nonEmpty.total > 0) text += toolOutputDetailHint(expanded);
	if (expanded && rewrite) text += `\n${formatRtkRewriteDetails(rewrite, theme)}`;
	if (expanded || (preview && nonEmpty.lines.length > 0)) {
		text += `\n${buildPreviewText(nonEmpty.lines, expanded, theme, bashCollapsedLimit(), nonEmpty.total, (line) => theme.fg("dim", line || " "))}`;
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
		syncBashDuration(ctx);
		const rewrite = bash ? ensureRtkRewriteForContext(ctx, args) : undefined;
		const command = typeof args?.command === "string" ? args.command : "";
		const finished = ctx.state._bashResult;
		const settled = ctx.argsComplete === true || ctx.executionStarted === true || !!finished;
		const fileEdit = bash && settled ? bashRowFileEdit(command, finished, ctx.isError === true, configs().scope.getStore()?.config) : undefined;
		const label = bash ? bashIntentLabel(args, ctx) : "";
		if (fileEdit) return makeText(ctx.lastComponent, fileEditCall(fileEdit, command, label, finished, theme, ctx, cwd));
		// While the arguments still stream every delta is a new command string; cache only settled ones.
		const presentation = !bash ? powershellPresentation(command) : settled ? cachedBashPresentation(command) : buildBashCommandPresentation(command);
		return makeText(ctx.lastComponent, commandCall(bash ? "Bash" : "PS>", presentation, label, settled, !!rewrite, theme, ctx));
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		syncBashDuration(ctx, isPartial);
		const rewrite = bash ? ensureRtkRewriteForContext(ctx, ctx.args) : undefined;
		const output = result.content[0]?.type === "text" ? coloredText(result.content[0].text) : "";
		if (isPartial) return makeText(ctx.lastComponent, runningOutput(result, output, rewrite, expanded, theme, ctx));

		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		const details: BashToolDetails & BashRowDetails = result.details ?? {};
		const finished = () => finishedOutput(output, details, rewrite, expanded, theme, ctx);
		const fileEdit = bash ? bashRowFileEdit(ctx.args?.command, details, ctx.isError === true, configs().scope.getStore()?.config) : undefined;
		// A failed command may still have changed its files.
		if (fileEdit && details.fileEdits && (!ctx.isError || details.fileEdits.length > 0)) {
			const printed = output !== "(no output)" && /\S/.test(output);
			const status = ctx.isError || (expanded && printed) ? finished() : undefined;
			const note = status === undefined && printed ? hiddenOutputNote(output, details, theme) : undefined;
			return renderBashFileEditResult(fileEdit, details.fileEdits, details.fileEditsUnknown ?? [], theme, ctx, ctx.cwd ?? cwd, { status, note });
		}
		return makeText(ctx.lastComponent, withBranch(finished(), theme));
	},
});
