import { basename, dirname, resolve } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getImageDimensions, imageFallback, type Text } from "@earendil-works/pi-tui";

import { linkedPath, shortPath } from "../ansi";
import { isExport } from "../components";
import { palette } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	clearBlinkTimer, getTextContent, lineCountLabel, liveLineCountTrailing, renderFailedOutput, renderOutput,
	runningPreviewBlock, setToolStatus, stableCallSummary, syncToolCallStatus, toolHeader, toolOutputDetailHint,
	toolStatusDot, withBranch, type RowRenderers,
} from "../tool-row";
import { argText, getStringArg, searchSummary } from "./summaries";
import { countMatches, parseListOutput, parseReadOutput } from "./tool-output";
import { outputMode } from "../../session/scope";

// ---------------------------------------------------------------------------
// File icons — Nerd Font glyphs (requires Nerd Font terminal)
// ---------------------------------------------------------------------------

const NF_DIR = `\x1b[38;2;100;140;220m\ue5ff\x1b[0m`;
const NF_DEFAULT = `\x1b[38;2;80;80;80m\uf15b\x1b[0m`;

const EXT_ICON: Record<string, string> = {
	ts: `\x1b[38;2;49;120;198m\ue628\x1b[0m`,
	tsx: `\x1b[38;2;49;120;198m\ue7ba\x1b[0m`,
	js: `\x1b[38;2;241;224;90m\ue74e\x1b[0m`,
	jsx: `\x1b[38;2;97;218;251m\ue7ba\x1b[0m`,
	py: `\x1b[38;2;55;118;171m\ue73c\x1b[0m`,
	rs: `\x1b[38;2;222;165;132m\ue7a8\x1b[0m`,
	go: `\x1b[38;2;0;173;216m\ue724\x1b[0m`,
	java: `\x1b[38;2;204;62;68m\ue738\x1b[0m`,
	rb: `\x1b[38;2;204;52;45m\ue739\x1b[0m`,
	swift: `\x1b[38;2;255;172;77m\ue755\x1b[0m`,
	c: `\x1b[38;2;85;154;211m\ue61e\x1b[0m`,
	cpp: `\x1b[38;2;85;154;211m\ue61d\x1b[0m`,
	html: `\x1b[38;2;228;77;38m\ue736\x1b[0m`,
	css: `\x1b[38;2;66;165;245m\ue749\x1b[0m`,
	scss: `\x1b[38;2;207;100;154m\ue749\x1b[0m`,
	vue: `\x1b[38;2;65;184;131m\ue6a0\x1b[0m`,
	svelte: `\x1b[38;2;255;62;0m\ue697\x1b[0m`,
	json: `\x1b[38;2;241;224;90m\ue60b\x1b[0m`,
	yaml: `\x1b[38;2;160;116;196m\ue6a8\x1b[0m`,
	yml: `\x1b[38;2;160;116;196m\ue6a8\x1b[0m`,
	toml: `\x1b[38;2;160;116;196m\ue6b2\x1b[0m`,
	md: `\x1b[38;2;66;165;245m\ue73e\x1b[0m`,
	sh: `\x1b[38;2;137;180;130m\ue795\x1b[0m`,
	bash: `\x1b[38;2;137;180;130m\ue795\x1b[0m`,
	zsh: `\x1b[38;2;137;180;130m\ue795\x1b[0m`,
	lua: `\x1b[38;2;81;160;207m\ue620\x1b[0m`,
	php: `\x1b[38;2;137;147;186m\ue73d\x1b[0m`,
	sql: `\x1b[38;2;218;218;218m\ue706\x1b[0m`,
	xml: `\x1b[38;2;228;77;38m\ue619\x1b[0m`,
	graphql: `\x1b[38;2;224;51;144m\ue662\x1b[0m`,
	dockerfile: `\x1b[38;2;56;152;236m\ue7b0\x1b[0m`,
	lock: `\x1b[38;2;130;130;130m\uf023\x1b[0m`,
	png: `\x1b[38;2;160;116;196m\uf1c5\x1b[0m`,
	jpg: `\x1b[38;2;160;116;196m\uf1c5\x1b[0m`,
	svg: `\x1b[38;2;255;180;50m\uf1c5\x1b[0m`,
	gif: `\x1b[38;2;160;116;196m\uf1c5\x1b[0m`,
};

const NAME_ICON: Record<string, string> = {
	"package.json": `\x1b[38;2;137;180;130m\ue71e\x1b[0m`,
	"tsconfig.json": `\x1b[38;2;49;120;198m\ue628\x1b[0m`,
	".gitignore": `\x1b[38;2;222;165;132m\ue702\x1b[0m`,
	"dockerfile": `\x1b[38;2;56;152;236m\ue7b0\x1b[0m`,
	"makefile": `\x1b[38;2;130;130;130m\ue615\x1b[0m`,
	"readme.md": `\x1b[38;2;66;165;245m\ue73e\x1b[0m`,
	"license": `\x1b[38;2;218;218;218m\ue60a\x1b[0m`,
};

function fileIcon(fp: string): string {
	const base = fp.split('/').pop()?.toLowerCase() ?? '';
	if (NAME_ICON[base]) return `${NAME_ICON[base]} `;
	const ext = base.includes('.') ? base.split('.').pop() ?? '' : '';
	return EXT_ICON[ext] ? `${EXT_ICON[ext]} ` : `${NF_DEFAULT} `;
}

function dirIcon(): string {
	return `${NF_DIR} `;
}

function isSkillFile(path: unknown): boolean {
	return typeof path === "string" && basename(path) === "SKILL.md";
}

function getFirstImageBlock(result: any): { data: string; mimeType: string } | undefined {
	if (!Array.isArray(result?.content)) return undefined;
	return result.content.find((block: any) => block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string");
}

function getReadImageFallback(result: any, ctx: RowContext): string {
	const image = getFirstImageBlock(result);
	if (!image) return "";
	let dimensions;
	try {
		dimensions = getImageDimensions(image.data, image.mimeType) ?? undefined;
	} catch {
		dimensions = undefined;
	}
	const path = getStringArg(ctx.args, "path", "file_path");
	const filename = path ? shortPath(ctx.cwd ?? process.cwd(), path) : undefined;
	return imageFallback(image.mimeType, dimensions, filename);
}

function renderReadImageResult(result: any, shown: boolean, theme: Theme, ctx: RowContext): Text {
	const image = getFirstImageBlock(result);
	const mimeType = image?.mimeType ?? "image";
	const unsupported = result.details?.imageUnsupportedByModel;
	const summary = `${theme.fg("success", "Image loaded")} ${theme.fg("muted", `[${mimeType}]`)}`
		+ (unsupported ? `\n${theme.fg("warning", `${unsupported} does not support images; it saw a placeholder instead`)}` : "");
	if (!shown) {
		const hidden = !unsupported && outputMode("read") === "hidden" && !isExport(ctx);
		return makeText(ctx.lastComponent, hidden ? "" : withBranch(`${summary}${toolOutputDetailHint(false)}`, theme));
	}

	const noteLines = getTextContent(result)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !/^Read image file\b/i.test(line));
	const lines = [summary, ...noteLines.map((line) => theme.fg("dim", line))];
	if (!getCapabilities().images || !ctx.showImages) {
		const fallback = getReadImageFallback(result, ctx);
		if (fallback) lines.push(theme.fg("toolOutput", fallback));
	}
	return makeText(ctx.lastComponent, withBranch(lines.join("\n"), theme));
}

export const readRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		syncToolCallStatus(ctx);
		// SKILL.md reads: render as [skill] block matching /skill:name style
		const rawPath = argText(args?.path);
		const absPath = resolve(ctx.cwd ?? cwd, rawPath);
		if (isSkillFile(rawPath)) {
			const skillName = basename(dirname(absPath)) || "SKILL.md";
			const line =
				theme.fg("customMessageLabel", `\x1b[1m[skill]\x1b[22m `) +
				theme.fg("customMessageText", skillName);
			return makeText(ctx.lastComponent, `${toolStatusDot(ctx, theme)}${line}${liveLineCountTrailing(ctx, theme)}`);
		}
		const summary = stableCallSummary(ctx, "_callSummary", () => {
			let value = linkedPath(ctx.cwd ?? cwd, rawPath);
			if (args.offset || args.limit) {
				const parts: string[] = [];
				if (args.offset) parts.push(`offset=${argText(args.offset)}`);
				if (args.limit) parts.push(`limit=${argText(args.limit)}`);
				value += ` ${theme.fg("muted", `(${parts.join(", ")})`)}`;
			}
			return value;
		});
		return makeText(
			ctx.lastComponent,
			toolHeader("Read", summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme)),
		);
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		if (isPartial) {
			return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		}
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		if (getFirstImageBlock(result)) return renderReadImageResult(result, expanded || outputMode("read") === "preview", theme, ctx);
		const text = getTextContent(result);
		if (ctx.isError) return renderFailedOutput(text, expanded, theme, ctx);
		const { lines, notice, limited } = parseReadOutput(text, ctx.args, result.details);
		// A skill is named, not quoted, until its row is opened.
		if (!expanded && isSkillFile(ctx.args?.path)) return makeText(ctx.lastComponent, "");
		const status = theme.fg("muted", `${lineCountLabel(lines.length)} loaded`) + (limited ? theme.fg("warning", " (truncated)") : "");
		return renderOutput(outputMode("read"), status, lines, notice, expanded, theme, ctx, (line) => theme.fg("dim", line || " "));
	},
});

export const grepRow: RowRenderers = {
	renderCall(args, theme, ctx) {
		syncToolCallStatus(ctx);
		const summary = stableCallSummary(ctx, "_callSummary", () => searchSummary(args));
		return makeText(
			ctx.lastComponent,
			toolHeader("Grep", summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme)),
		);
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		if (isPartial) {
			return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		}
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		if (ctx.isError) return renderFailedOutput(getTextContent(result), expanded, theme, ctx);
		const { lines, notice, limited } = parseListOutput(getTextContent(result), result.details);
		const matches = countMatches(lines);
		const label = lines.length === 0 ? "no matches" : matches === undefined ? `${lineCountLabel(lines.length)} returned` : `${matches} match${matches === 1 ? "" : "es"}`;
		const status = theme.fg("muted", label) + (limited ? theme.fg("warning", " (truncated)") : "");
		return renderOutput(outputMode("grep"), status, lines, notice, expanded, theme, ctx, (line) => theme.fg("dim", line));
	},
};

export const findRow: RowRenderers = {
	renderCall(args, theme, ctx) {
		syncToolCallStatus(ctx);
		const summary = stableCallSummary(ctx, "_callSummary", () => searchSummary(args));
		return makeText(
			ctx.lastComponent,
			toolHeader("Find", summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme)),
		);
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		if (isPartial) {
			return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		}
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		if (ctx.isError) return renderFailedOutput(getTextContent(result), expanded, theme, ctx);
		const { lines, notice, limited } = parseListOutput(getTextContent(result), result.details);
		const label = lines.length === 0 ? "no files found" : `${lines.length} file${lines.length === 1 ? "" : "s"}`;
		const status = theme.fg("muted", label) + (limited ? theme.fg("warning", " (truncated)") : "");
		return renderOutput(outputMode("find"), status, lines, notice, expanded, theme, ctx, (line) => `  ${fileIcon(line.trim())}${theme.fg("dim", line.trim())}`);
	},
};

export const lsRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		syncToolCallStatus(ctx);
		const summary = stableCallSummary(ctx, "_callSummary", () => linkedPath(ctx.cwd ?? cwd, argText(args?.path) || "."));
		return makeText(
			ctx.lastComponent,
			toolHeader("List", summary, theme, toolStatusDot(ctx, theme), liveLineCountTrailing(ctx, theme)),
		);
	},
	renderResult(result, { expanded, isPartial }, theme, ctx) {
		if (isPartial) {
			return makeText(ctx.lastComponent, runningPreviewBlock(result, expanded, theme, ctx));
		}
		clearBlinkTimer(ctx);
		setToolStatus(ctx, ctx.isError ? "error" : "success");
		if (ctx.isError) return renderFailedOutput(getTextContent(result), expanded, theme, ctx);
		const { lines, notice, limited } = parseListOutput(getTextContent(result), result.details);
		const label = lines.length === 0 ? "empty directory" : `${lines.length} entr${lines.length === 1 ? "y" : "ies"}`;
		const status = theme.fg("muted", label) + (limited ? theme.fg("warning", " (truncated)") : "");
		return renderOutput(outputMode("ls"), status, lines, notice, expanded, theme, ctx, (item, index) => {
			const isDir = item.endsWith("/");
			const prefix = `${palette().FG_RULE}${index === lines.length - 1 ? "\u2514" : "\u251c"}\u2500\u2500${palette().D_RST} `;
			return `${prefix}${isDir ? dirIcon() : fileIcon(item)}${isDir ? theme.fg("accent", theme.bold(item)) : theme.fg("dim", item)}`;
		});
	},
});
