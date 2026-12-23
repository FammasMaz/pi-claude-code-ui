import { basename, dirname, resolve } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getImageDimensions, imageFallback, type Text } from "@earendil-works/pi-tui";

import { linkedPath, localPath, shortPath, withoutColors } from "../ansi";
import { palette } from "../palette";
import type { RowContext } from "../row-state";
import { makeText } from "../text";
import {
	callHeader, finishStatus, getColoredContent, getFirstImageBlock, getTextContent, lineCountLabel, liveLineCountTrailing, renderOutput, resultRenderer,
	stableCallSummary, syncToolCallStatus, toolOutputDetailHint, toolStatusDot, withBranch, type RowRenderers,
} from "../tool-row";
import { argText, getStringArg, readRange, searchSummary } from "./summaries";
import { countMatches, parseListOutput, parseReadOutput } from "./tool-output";
import { outputMode } from "../../session/scope";
import { expandHome } from "../../shared/bash-file-edit";

// ---------------------------------------------------------------------------
// File icons — Nerd Font glyphs (requires Nerd Font terminal)
// ---------------------------------------------------------------------------

const NF_DIR = `\x1b[38;2;100;140;220m\ue5ff\x1b[0m`;
const NF_DEFAULT = `\x1b[38;2;80;80;80m\uf15b\x1b[0m`;

const EXT_ICON = new Map(Object.entries<string>({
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
}));

const NAME_ICON = new Map(Object.entries<string>({
	"package.json": `\x1b[38;2;137;180;130m\ue71e\x1b[0m`,
	"tsconfig.json": `\x1b[38;2;49;120;198m\ue628\x1b[0m`,
	".gitignore": `\x1b[38;2;222;165;132m\ue702\x1b[0m`,
	"dockerfile": `\x1b[38;2;56;152;236m\ue7b0\x1b[0m`,
	"makefile": `\x1b[38;2;130;130;130m\ue615\x1b[0m`,
	"readme.md": `\x1b[38;2;66;165;245m\ue73e\x1b[0m`,
	"license": `\x1b[38;2;218;218;218m\ue60a\x1b[0m`,
}));

function fileIcon(fp: string): string {
	const base = fp.split('/').pop()?.toLowerCase() ?? '';
	const ext = base.includes('.') ? base.split('.').pop() ?? '' : '';
	return `${NAME_ICON.get(base) ?? EXT_ICON.get(ext) ?? NF_DEFAULT} `;
}

function isSkillFile(path: unknown): boolean {
	return typeof path === "string" && basename(path) === "SKILL.md";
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

const NO_IMAGES_RE = /^\[Current model does not support images\./m;

function renderReadImageResult(result: any, expanded: boolean, theme: Theme, ctx: RowContext): Text {
	const mimeType = getFirstImageBlock(result)?.mimeType ?? "image", mode = outputMode("read");
	const loaded = `${theme.fg("success", "Image loaded")} ${theme.fg("muted", `[${mimeType}]`)}`;
	// Pi 1.0.1 has only a line in the text.
	const unsupported = result.details?.imageUnsupportedByModel ?? (NO_IMAGES_RE.test(getTextContent(result)) ? "The model" : undefined);
	if (!expanded || mode !== "preview") {
		if (!unsupported) return renderOutput(mode, loaded, [], undefined, expanded, theme, ctx, (line) => line, true);
		// Always there: the answer that follows rests on a picture nobody looked at.
		return makeText(ctx.lastComponent, withBranch(`${theme.fg("warning", `${unsupported} cannot see images`)}${mode === "preview" ? toolOutputDetailHint(false) : ""}`, theme, false, false));
	}
	const warning = unsupported ? `\n${theme.fg("warning", `${unsupported} does not support images; it saw a placeholder instead`)}` : "";

	const noteLines = getTextContent(result)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !/^Read image file\b/i.test(line) && !NO_IMAGES_RE.test(line));
	const lines = [`${loaded}${warning}`, ...noteLines.map((line) => theme.fg("dim", line))];
	if (!getCapabilities().images || !ctx.showImages) {
		const fallback = getReadImageFallback(result, ctx);
		if (fallback) lines.push(theme.fg("toolOutput", fallback));
	}
	return makeText(ctx.lastComponent, withBranch(lines.join("\n"), theme));
}

const truncatedMark = (limited: boolean, theme: Theme): string => limited ? theme.fg("warning", " (truncated)") : "";

/** Reading a skill looks like calling it: "[skill] name". */
function skillHeader(path: string, theme: Theme, ctx: RowContext): string {
	syncToolCallStatus(ctx);
	const name = theme.fg("customMessageLabel", "\x1b[1m[skill]\x1b[22m ") + theme.fg("customMessageText", basename(dirname(path)) || "SKILL.md");
	return `${toolStatusDot(ctx, theme)}${name}${liveLineCountTrailing(ctx, theme)}`;
}

export const readRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		const path = argText(args?.path);
		if (isSkillFile(path)) return makeText(ctx.lastComponent, skillHeader(resolve(ctx.cwd ?? cwd, expandHome(localPath(path))), theme, ctx));
		const summary = stableCallSummary(ctx, "_callSummary", () => {
			const range = readRange(args);
			return linkedPath(ctx.cwd ?? cwd, path) + (range && ` ${theme.fg("muted", range)}`);
		});
		return makeText(ctx.lastComponent, callHeader("Read", summary, theme, ctx));
	},
	renderResult: resultRenderer((result, expanded, theme, ctx) => {
		if (getFirstImageBlock(result)) return renderReadImageResult(result, expanded, theme, ctx);
		const hasText = Array.isArray(result?.content) && result.content.some((block: any) => block?.type === "text" && typeof block.text === "string");
		if (!hasText) {
			finishStatus(ctx, true);
			return makeText(ctx.lastComponent, withBranch(theme.fg("error", "No text content"), theme));
		}
		const mode = outputMode("read"), { lines, notice, limited } = parseReadOutput(getColoredContent(result), ctx.args, result.details);
		// A skill is named, not quoted, until its row is opened.
		if (isSkillFile(ctx.args?.path) && !(expanded && mode === "preview")) return makeText(ctx.lastComponent, "");
		const status = theme.fg("muted", `${lineCountLabel(lines.length)} loaded`) + truncatedMark(limited, theme);
		return renderOutput(mode, status, lines, notice, expanded, theme, ctx, (line) => theme.fg("dim", line || " "));
	}),
});

/** The result of Grep, Find and Ls: `describe` says what the lines are. */
const listRenderer = (
	name: string,
	empty: string,
	read: (result: any) => string,
	describe: (lines: string[], args: any) => string,
	styleLine: (theme: Theme, lines: string[]) => (line: string, index: number) => string,
	moreLine?: (theme: Theme) => (remaining: number, hint: string) => string,
) => resultRenderer((result, expanded, theme, ctx) => {
	const { lines, notice, limited } = parseListOutput(read(result), result.details, empty);
	const status = theme.fg("muted", describe(lines, ctx.args)) + truncatedMark(limited, theme);
	return renderOutput(outputMode(name), status, lines, notice, expanded, theme, ctx, styleLine(theme, lines), undefined, moreLine?.(theme));
});

const searchCall = (label: string): RowRenderers["renderCall"] => (args, theme, ctx) =>
	makeText(ctx.lastComponent, callHeader(label, stableCallSummary(ctx, "_callSummary", () => searchSummary(args)), theme, ctx));

function describeMatches(lines: string[], args: any): string {
	if (lines.length === 0) return "no matches";
	const allowContext = Number(args?.context) > 0 || lines.some((line) => !/:\d+:(?: |$)/.test(withoutColors(line)));
	const matches = countMatches(lines, allowContext);
	return matches === undefined ? `${lineCountLabel(lines.length)} returned` : `${matches} match${matches === 1 ? "" : "es"}`;
}

export const grepRow: RowRenderers = {
	renderCall: searchCall("Grep"),
	renderResult: listRenderer("grep", "No matches found", getColoredContent, describeMatches, (theme) => (line) => theme.fg("dim", line)),
};

export const findRow: RowRenderers = {
	renderCall: searchCall("Find"),
	renderResult: listRenderer("find", "No files found matching pattern", getTextContent,
		({ length }) => length === 0 ? "no files found" : `${length} file${length === 1 ? "" : "s"}`,
		(theme) => (line) => `  ${fileIcon(line.trim())}${theme.fg("dim", line.trim())}`,
		(theme) => (remaining, hint) => theme.fg("muted", `  … ${remaining} more file${remaining === 1 ? "" : "s"}${hint}`)),
};

export const lsRow = (cwd: string): RowRenderers => ({
	renderCall(args, theme, ctx) {
		const summary = stableCallSummary(ctx, "_callSummary", () => linkedPath(ctx.cwd ?? cwd, argText(args?.path) || "."));
		return makeText(ctx.lastComponent, callHeader("List", summary, theme, ctx));
	},
	renderResult: listRenderer("ls", "(empty directory)", getTextContent,
		({ length }) => length === 0 ? "empty directory" : `${length} entr${length === 1 ? "y" : "ies"}`,
		(theme, { length }) => (item, index) => {
			const branch = `${palette().FG_RULE}${index === length - 1 ? "└" : "├"}──${palette().D_RST} `;
			return branch + (item.endsWith("/") ? `${NF_DIR} ${theme.fg("accent", theme.bold(item))}` : `${fileIcon(item)}${theme.fg("dim", item)}`);
		},
		(theme) => (remaining, hint) => `${palette().FG_RULE}└──${palette().D_RST} ${theme.fg("muted", `… ${remaining} more entr${remaining === 1 ? "y" : "ies"}${hint}`)}`),
});
