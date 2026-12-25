import { Markdown, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { brightenRenderedLine, clampLineWidth, copySkip, normalizeLeadingCheckGlyph, RESET, stripAnsi, stripTransientMagicContextTags } from "./ansi";
import { buildParagraphSegments, renderMathBlock, type MarkdownOptions, type MarkdownThemeLike, type ParagraphSegment } from "./math";
import { palette } from "./palette";
import { isCodeBoxChromeLine, sanitizeRenderedTextBlockLines, type LineCache } from "./text";
import { prefixThinkingLine } from "./thinking";

/** Unordered list marker: monochrome ◉ (fisheye) instead of "- " (thinking blocks skip this). */
function assistantListBulletMarker(marker: string): string {
	if (marker.startsWith("- ")) return `◉ ${marker.slice(2)}`;
	return marker;
}

export function copySafeMarkdownTheme(theme: MarkdownThemeLike): MarkdownThemeLike {
	const listBullet = theme.listBullet;
	return {
		...theme,
		link: (text: string) => stripAnsi(text),
		linkUrl: (text: string) => stripAnsi(text),
		listBullet: listBullet
			? (marker: string) => listBullet(assistantListBulletMarker(marker))
			: (marker: string) => assistantListBulletMarker(marker),
	};
}

// Both paragraphs: with a `cache` the message is streaming. It then gives its paragraph every new text, and the Markdown
// inside is kept, as Pi keeps its own. Without one, nothing but the drawn lines stays.

function padTextLine(line: string, width: number): string {
	const gap = width - visibleWidth(line);
	return gap > 0 ? line + " ".repeat(gap) : gap < 0 ? truncateToWidth(line, width, "", false) : line;
}

/** A line of text behind its gutter, whether the dot may stand there instead, and whether it tells how a task ended. */
function drawTextLine(line: string, width: number) {
	const plain = stripAnsi(line);
	return {
		text: padTextLine(`${copySkip("   ")}${line}`, width),
		takesDot: plain.trim() !== "" && !isCodeBoxChromeLine(line),
		taskStatus: /\b(?:transcript:|No output\.|Wrapped up)/.test(plain),
	};
}

export class DottedParagraph {
	private segments: ParagraphSegment[];
	private markdownTheme: MarkdownThemeLike;
	private options?: MarkdownOptions;
	private cache?: LineCache;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(text: string, markdownTheme: MarkdownThemeLike, options?: MarkdownOptions, cache?: LineCache) {
		this.markdownTheme = copySafeMarkdownTheme(markdownTheme);
		this.options = options;
		this.cache = cache;
		this.segments = buildParagraphSegments(stripTransientMagicContextTags(text), this.markdownTheme, options);
	}

	setText(text: string): void {
		this.segments = buildParagraphSegments(stripTransientMagicContextTags(text), this.markdownTheme, this.options, this.segments);
		this.cachedLines = undefined;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		for (const segment of this.segments) {
			if (segment.kind === "markdown") segment.md.invalidate();
		}
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		if (safeWidth <= 0) {
			this.cachedWidth = width;
			this.cachedLines = [""];
			return this.cachedLines;
		}
		// " ● " = 1 margin + dot + space = 3 visible chars
		const PREFIX_W = 3;
		if (safeWidth <= PREFIX_W) {
			this.cachedWidth = width;
			this.cachedLines = [clampLineWidth(" ● ", safeWidth)];
			return this.cachedLines;
		}
		const contentWidth = safeWidth - PREFIX_W;
		const lines = this.segments.flatMap((segment) => {
			return segment.kind === "math"
				? renderMathBlock(segment.raw, contentWidth, this.markdownTheme)
				: sanitizeRenderedTextBlockLines(segment.md.render(contentWidth), contentWidth, this.cache);
		});
		const draw = (line: string) => this.cache ? this.cache.get(drawTextLine, line, safeWidth) : drawTextLine(line, safeWidth);
		let displayLines = lines, drawn = lines.map(draw);
		if (drawn.some((line) => line.taskStatus)) {
			displayLines = lines.map(normalizeLeadingCheckGlyph);
			drawn = displayLines.map(draw);
		}
		const first = drawn.findIndex((line) => line.takesDot);
		const rendered = drawn.map((line, index) => index === first ? padTextLine(`${copySkip(" ● ")}${displayLines[index]}`, safeWidth) : line.text);
		this.cachedWidth = width;
		this.cachedLines = rendered;
		return rendered;
	}
}

const drawThinkingLine = (line: string, width: number) => clampLineWidth(`${copySkip("   ")}${line}`, width);

export class ThinkingParagraph {
	private text: string;
	private markdown?: InstanceType<typeof Markdown>;
	private cache?: LineCache;
	private hovered = false;
	private cachedWidth?: number;
	private cachedLines?: string[];
	private cachedHovered = false;
	private chromeEpoch = -1;
	private markdownTheme: MarkdownThemeLike;
	private options?: MarkdownOptions;
	private preview = 0;
	/** Whether the last drawing left lines out. */
	folded = false;

	setHovered(hovered: boolean): void {
		if (this.hovered === hovered) return;
		this.hovered = hovered;
		this.invalidate();
	}

	/** Draw only the last `lines` lines, or all of them for 0. */
	setPreview(lines: number): void {
		if (this.preview === lines) return;
		this.preview = lines;
		this.cachedLines = undefined;
	}

	readonly run: number;

	constructor(text: string, run: number, markdownTheme: MarkdownThemeLike, options?: MarkdownOptions, cache?: LineCache) {
		this.run = run;
		this.markdownTheme = markdownTheme;
		this.cache = cache;
		// Prefix only the renderer's private copy. The assistant message itself is
		// canonical session data and must remain untouched for compaction replay.
		this.text = prefixThinkingLine(stripTransientMagicContextTags(text));
		this.options = options;
	}

	setText(text: string): void {
		this.text = prefixThinkingLine(stripTransientMagicContextTags(text));
		this.markdown?.setText(this.text);
		this.cachedLines = undefined;
	}

	private thinkingMarkdown(): InstanceType<typeof Markdown> {
		const DIM_FG = palette().WORKED_LINE_FG;
		const wrap = (s: string) => `${DIM_FG}${s}`;
		const wrapPlain = (s: string) => wrap(stripAnsi(s));
		// Since 1.11, Pi's theme also says where a link leads and whether to print its target.
		const { resolveLink, showLinkUrls } = this.markdownTheme as any;
		const plainTheme: ConstructorParameters<typeof Markdown>[3] = {
			...{ resolveLink, showLinkUrls },
			heading: wrap,
			link: wrapPlain,
			linkUrl: wrapPlain,
			code: wrap,
			codeBlock: wrap,
			codeBlockBorder: wrap,
			quote: wrap,
			quoteBorder: wrap,
			hr: wrap,
			listBullet: (marker: string) => wrap(marker),
			bold: wrap,
			italic: wrap,
			strikethrough: wrap,
			underline: wrap,
			highlightCode: (code: string, _lang?: string) => code.split("\n").map((line) => `${DIM_FG}${line}`),
		};
		const plainStyle: ConstructorParameters<typeof Markdown>[4] = {
			italic: false,
			color: (s: string) => `${DIM_FG}${s}`,
		};
		const markdown = new Markdown(this.text, 0, 0, plainTheme, plainStyle, this.options);
		if (this.cache) this.markdown = markdown;
		return markdown;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.markdown = undefined;
		this.chromeEpoch = -1;
	}

	render(width: number): string[] {
		if (
			this.cachedLines
			&& this.cachedWidth === width
			&& this.cachedHovered === this.hovered
			&& this.chromeEpoch === palette().epoch
		) {
			return this.cachedLines;
		}
		const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		if (safeWidth <= 0) {
			this.cachedWidth = width;
			this.cachedLines = [""];
			this.chromeEpoch = palette().epoch;
			return this.cachedLines;
		}
		const md = this.markdown ?? this.thinkingMarkdown();
		// " ∴ " = 1 margin + symbol + space = 3 visible chars
		const PREFIX_W = 3;
		const prefix = `${palette().WORKED_LINE_FG}∴${RESET}`;
		if (safeWidth <= PREFIX_W) {
			this.cachedWidth = width;
			this.cachedLines = [clampLineWidth(` ${prefix} `, safeWidth)];
			return this.cachedLines;
		}
		const all = sanitizeRenderedTextBlockLines(md.render(safeWidth - PREFIX_W), safeWidth - PREFIX_W, this.cache);
		const lines = this.preview ? all.slice(-this.preview) : all;
		this.folded = lines.length < all.length;
		const displayLines = this.hovered ? lines.map((line) => brightenRenderedLine(line)) : lines;
		const first = displayLines.findIndex((line) => stripAnsi(line).trim());
		const rendered = displayLines.map((line, index) => {
			if (index !== first) return this.cache ? this.cache.get(drawThinkingLine, line, safeWidth) : drawThinkingLine(line, safeWidth);
			if (this.folded) return clampLineWidth(`${copySkip(` ${prefix} `)}${line}`, safeWidth);
			// The "Thinking: " label is presentation added by prefixThinkingLine, not the thought.
			const unlabeled = line.replace(/^((?:\x1b\[[0-9;]*m)*)Thinking: /, (_match, esc: string) => `${esc}${copySkip("Thinking: ")}`);
			return clampLineWidth(`${copySkip(` ${prefix} `)}${unlabeled}`, safeWidth);
		});
		this.cachedWidth = width;
		this.cachedHovered = this.hovered;
		this.cachedLines = rendered;
		this.chromeEpoch = palette().epoch;
		return rendered;
	}
}
