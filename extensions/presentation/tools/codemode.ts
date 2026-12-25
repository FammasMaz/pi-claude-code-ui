import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Text } from "@earendil-works/pi-tui";

import { CLIP_MARK, plainText, singleLine, WRAP_MARK } from "../ansi";
import { isExport } from "../components";
import { currentThemePaletteFingerprint, palette } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	buildPreviewText, clearBlinkTimer, lineCountLabel, setToolStatus, setupBlinkTimer, stableCallSummary,
	syncToolCallStatus, toolHeader, toolOutputDetailHint, toolStatusDot, withBranch, withClippedBranch,
} from "../tool-row";
import { formatBashDuration } from "./bash-command";
import { bashHeaderTrailing, syncBashDuration } from "./shell";
import { packageCallCount } from "./packages";
import { callSentence, getToolArgSummary, summarizeText } from "./summaries";
import { parseCodemodeOutput, type NestedCall } from "./tool-output";
import { expandedPreviewLimit, liveToolPreviewEnabled, liveToolPreviewLimit, previewLimit } from "../../session/scope";
import { toolDisplayName } from "../../shared/tool-names";

function scriptLines(args: any): string[] {
	const code = typeof args?.code === "string" ? plainText(args.code).trimEnd() : "";
	return code ? code.split("\n") : [];
}

function scriptBlock(lines: string[], theme: Theme, ctx: RowContext): string {
	const shown = lines.slice(0, expandedPreviewLimit()).join("\n");
	const key = `${palette().epoch}\n${currentThemePaletteFingerprint()}\n${shown}`;
	if (ctx.state._script?.key !== key) ctx.state._script = { key, lines: highlightCode(shown, "javascript") };
	return buildPreviewText(ctx.state._script.lines, true, theme, previewLimit(), lines.length, (line) => line || " ");
}

export function renderCodemodeCall(args: any, theme: Theme, ctx: RowContext): Text {
	syncToolCallStatus(ctx);
	syncBashDuration(ctx);
	const script = scriptLines(args);
	// Comments, `// @options:` included, do not say what the script runs.
	const summary = stableCallSummary(ctx, "_callSummary", () =>
		summarizeText(script.find((line) => line.trim() && !line.trim().startsWith("//")) ?? "", 72));
	const header = toolHeader("Codemode", summary, theme, toolStatusDot(ctx, theme), bashHeaderTrailing(ctx, theme)).replace(WRAP_MARK, CLIP_MARK);
	if (!ctx.expanded || script.length === 0) return makeText(ctx.lastComponent, header);
	return makeText(ctx.lastComponent, `${header}\n${withBranch(scriptBlock(script, theme, ctx), theme, true, false)}`);
}

/** Classifier calls cost fractions of a cent. */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** Undefined for long ones: Pi cuts them after 200 characters, which leaves no JSON to read. */
function callArgs({ args }: NestedCall): object | undefined {
	try {
		const parsed = JSON.parse(args as string);
		return parsed && typeof parsed === "object" ? parsed : undefined;
	} catch { return undefined; }
}

/** As on the tool's own row. */
function callSummary(call: NestedCall, cwd: string): string {
	const { name, args: raw } = call, args = callArgs(call);
	if (typeof raw !== "string" || raw === "{}") return "";
	try {
		if (args) return singleLine(getToolArgSummary({ toolName: name, args, cwd })) || singleLine(raw);
	} catch { /* not what this tool takes */ }
	return singleLine(raw);
}

function formatNestedCall(call: NestedCall, expanded: boolean, theme: Theme, ctx: RowContext): string {
	const icon = call.status === "ok" ? theme.fg("success", "✓")
		: call.status === "error" ? theme.fg("error", "✗")
			: call.status === "cancelled" ? theme.fg("muted", "⊘") : theme.fg("warning", "…");
	const parts = [icon, theme.fg("toolTitle", toolDisplayName(call.name))];
	const summary = callSummary(call, ctx.cwd ?? process.cwd());
	if (summary) parts.push(theme.fg("muted", expanded ? summary : summarizeText(summary, 72)));
	if (call.durationMs !== undefined) {
		const ms = call.durationMs;
		parts.push(theme.fg("dim", ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : formatBashDuration(ms)));
	}
	if (call.cost) parts.push(theme.fg("dim", formatCost(call.cost)));
	const error = expanded && call.error ? plainText(call.error).split("\n").map((line) => `\n    ${theme.fg("error", line)}`).join("") : "";
	return parts.join(" ") + error;
}

/** Nested calls get no rows of their own: their time, errors and cost show only here. */
export function renderCodemodeResult(result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text {
	syncBashDuration(ctx, isPartial);
	const { calls, output, headline, lineCount, fullOutputPath } = parseCodemodeOutput(result.content, result.details, ctx.isError === true);
	const listCalls = (list: NestedCall[]) => {
		const lines = list.slice(0, expandedPreviewLimit()).map((call) => formatNestedCall(call, expanded, theme, ctx));
		if (list.length > lines.length) lines.push(theme.fg("muted", `... ${list.length - lines.length} more calls`));
		return lines.join("\n");
	};
	if (isPartial) {
		syncToolCallStatus(ctx);
		if (ctx.state?._toolStatus === "pending") setupBlinkTimer(ctx);
		const live = liveToolPreviewEnabled() ? liveToolPreviewLimit() : 0;
		if (expanded) return makeText(ctx.lastComponent, withBranch(listCalls(calls), theme, false, false));
		// Between two calls and until the script ends the last one stays: without its line the row would shrink and grow again.
		const running = calls.filter((call) => call.status === "running");
		const latest = live > 0 ? calls.slice(-live) : (running.length > 0 ? running : calls).slice(-1);
		return makeText(ctx.lastComponent, withClippedBranch(listCalls(latest), theme, false, false));
	}
	clearBlinkTimer(ctx);
	setToolStatus(ctx, ctx.isError ? "error" : "success");

	const blocks: string[] = [];
	if (calls.length > 0) {
		const count = (status: string) => calls.filter((call) => call.status === status).length;
		const failed = count("error"), cancelled = count("cancelled");
		const cost = calls.reduce((sum, call) => sum + (call.cost ?? 0), 0);
		const parts = [theme.fg("muted", callSentence(calls.map((call) => ({ name: call.name, count: packageCallCount(call.name, callArgs(call)) })), false))];
		if (failed > 0) parts.push(theme.fg("error", `${failed} failed`));
		if (cancelled > 0) parts.push(theme.fg("muted", `${cancelled} cancelled`));
		if (cost > 0) parts.push(theme.fg("muted", formatCost(cost)));
		blocks.push(parts.join(theme.fg("muted", " · ")));
	}
	const tone = ctx.isError ? "error" : "dim";
	if (expanded) {
		// An export draws the call only once, closed.
		const script = isExport(ctx) ? scriptLines(ctx.args) : [];
		if (script.length > 0) blocks.push(scriptBlock(script, theme, ctx));
		if (calls.length > 0) blocks.push(listCalls(calls));
		if (output) {
			const lines = output.split("\n");
			blocks.push(buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg(tone, line || " ")));
		}
	} else if (ctx.isError || (headline && calls.length === 0)) {
		// After calls that worked the output is mostly what they returned, which their sentence already sums up.
		const more = headline && lineCount > 1 ? theme.fg("muted", ` +${lineCountLabel(lineCount - 1)}`) : "";
		blocks.push(theme.fg(tone, headline ? truncateToWidth(headline, 100, "…") : "Failed") + more);
	}
	if (blocks.length === 0) blocks.push(ctx.isError ? theme.fg("error", "Failed") : theme.fg("success", "Done"));
	else if (!expanded) blocks[blocks.length - 1] += toolOutputDetailHint(expanded);
	if (expanded && fullOutputPath) blocks.push(theme.fg("muted", `Full output: ${fullOutputPath}`));
	// The first line is the script or its output when it is open and called nothing.
	return makeText(ctx.lastComponent, withBranch(blocks.join("\n"), theme, false, !expanded || calls.length > 0));
}
