import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Text } from "@earendil-works/pi-tui";

import { CLIP_MARK, plainText, singleLine, WRAP_MARK } from "../ansi";
import { isExport } from "../components";
import { palette } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	branchTree, buildPreviewText, callTimeTrailing, clipped, finishStatus, lineCountLabel, paintLines, stableCallSummary, stepIcon, syncCallTime,
	syncToolCallStatus, toolHeader, toolOutputDetailHint, toolStatusDot, withBranch, type RowRenderers,
} from "../tool-row";
import { packageCallCount } from "./packages";
import { callSentence, getToolArgSummary, summarizeText } from "./summaries";
import { parseCodemodeOutput, type NestedCall } from "./tool-output";
import { expandedPreviewLimit, liveToolPreviewEnabled, liveToolPreviewLimit, previewLimit } from "../../session/scope";
import { formatStepDuration } from "../../shared/duration";
import { toolDisplayName } from "../../shared/tool-names";

function scriptLines(args: any): string[] {
	const code = typeof args?.code === "string" ? plainText(args.code).trimEnd() : "";
	return code ? code.split("\n") : [];
}

function scriptBlock(lines: string[], theme: Theme, ctx: RowContext): string {
	const shown = lines.slice(0, expandedPreviewLimit()).join("\n");
	const key = `${palette().epoch}\n${shown}`;
	if (ctx.state._script?.key !== key) ctx.state._script = { key, lines: highlightCode(shown, "javascript") };
	return buildPreviewText(ctx.state._script.lines, true, theme, previewLimit(), lines.length, (line) => line || " ");
}

function renderCodemodeCall(args: any, theme: Theme, ctx: RowContext): Text {
	syncToolCallStatus(ctx);
	syncCallTime(ctx);
	const script = scriptLines(args);
	// Comments, `// @options:` included, do not say what the script runs unless they are all there is.
	const summary = stableCallSummary(ctx, "_callSummary", () =>
		summarizeText(script.find((line) => line.trim() && !line.trim().startsWith("//")) ?? script.find((line) => line.trim()) ?? "", 500));
	const showScript = ctx.expanded === true && script.length > 0;
	const header = toolHeader(
		"Codemode",
		showScript ? lineCountLabel(script.length) : summary,
		theme,
		toolStatusDot(ctx, theme),
		callTimeTrailing(ctx, theme),
		showScript ? "text" : "accent",
	).replace(WRAP_MARK, CLIP_MARK);
	if (!showScript) return makeText(ctx.lastComponent, header);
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
	const parts = [stepIcon(call.status, theme), theme.fg("toolTitle", toolDisplayName(call.name))];
	const summary = callSummary(call, ctx.cwd ?? process.cwd());
	if (summary) parts.push(theme.fg("accent", expanded ? summary : summarizeText(summary, 72)));
	const notes: string[] = [];
	if (call.durationMs !== undefined) notes.push(formatStepDuration(call.durationMs));
	if (call.cost) notes.push(formatCost(call.cost));
	if (call.status === "cancelled") notes.push("cancelled");
	const error = expanded && call.error ? `\n${paintLines(theme, "error", plainText(call.error))}` : "";
	return parts.join(" ") + theme.fg("muted", notes.map((note) => ` · ${note}`).join("")) + error;
}

/** Nested calls get no rows of their own: their time, errors and cost show only here. */
function renderCodemodeResult(result: any, expanded: boolean, isPartial: boolean, theme: Theme, ctx: RowContext): Text {
	syncCallTime(ctx, isPartial);
	const { calls, output, headline, lineCount, fullOutputPath } = parseCodemodeOutput(result.content, result.details, ctx.isError === true);
	const listCalls = (list: NestedCall[]): string[] => {
		const limit = expandedPreviewLimit();
		const lines = list.slice(0, limit).map((call) => formatNestedCall(call, expanded, theme, ctx));
		if (list.length > lines.length) {
			const hidden = list.slice(limit);
			const parts = [theme.fg("muted", `... ${hidden.length} more call${hidden.length === 1 ? "" : "s"}`)];
			const failed = hidden.filter((call) => call.status === "error").length;
			const cancelled = hidden.filter((call) => call.status === "cancelled").length;
			const cost = hidden.reduce((sum, call) => sum + (call.cost ?? 0), 0);
			if (failed > 0) parts.push(theme.fg("error", `${failed} failed`));
			if (cancelled > 0) parts.push(theme.fg("muted", `${cancelled} cancelled`));
			if (cost > 0) parts.push(theme.fg("muted", formatCost(cost)));
			lines.push(parts.join(theme.fg("muted", " · ")));
		}
		return lines;
	};
	if (isPartial) {
		syncToolCallStatus(ctx);
		const live = liveToolPreviewEnabled() ? liveToolPreviewLimit() : 0;
		if (expanded) return makeText(ctx.lastComponent, branchTree(listCalls(calls), theme));
		// Between two calls and until the script ends the last one stays: without its line the row would shrink and grow again.
		const running = calls.filter((call) => call.status === "running");
		const latest = live > 0 ? calls.slice(-live) : (running.length > 0 ? running : calls).slice(-1);
		return makeText(ctx.lastComponent, clipped(branchTree(listCalls(latest), theme)));
	}
	finishStatus(ctx);

	const blocks: string[] = [], script = scriptLines(ctx.args);
	const tone = ctx.isError ? "error" : "toolOutput";
	if (expanded) {
		// An export draws the call only once, closed.
		if (isExport(ctx) && script.length > 0) blocks.push(scriptBlock(script, theme, ctx));
		if (calls.length > 0) blocks.push(...listCalls(calls));
		if (output) {
			const lines = output.split("\n");
			blocks.push(buildPreviewText(lines, true, theme, previewLimit(), lines.length, (line) => theme.fg(tone, line || " ")));
		}
	} else {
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
		if (ctx.isError || (headline && calls.length === 0)) {
			// After calls that worked the output is mostly what they returned, which their sentence already sums up.
			const more = headline && lineCount > 1 ? theme.fg("muted", ` +${lineCountLabel(lineCount - 1)}`) : "";
			blocks.push(theme.fg(tone, headline ? truncateToWidth(headline, 100, "…") : "Failed") + more);
		}
	}
	const nothing = blocks.length === 0;
	if (nothing) blocks.push(ctx.isError ? theme.fg("error", "Failed") : theme.fg("muted", "Done"));
	if (!expanded && (!nothing || script.length > 1)) blocks[blocks.length - 1] += toolOutputDetailHint(expanded);
	if (fullOutputPath) blocks.push(theme.fg("muted", `Full output: ${fullOutputPath}`));
	return makeText(ctx.lastComponent, branchTree(blocks, theme));
}

export const codemodeRow: RowRenderers = {
	renderCall: renderCodemodeCall,
	renderResult: (result, { expanded, isPartial }, theme, ctx) => renderCodemodeResult(result, expanded, isPartial, theme, ctx),
};
