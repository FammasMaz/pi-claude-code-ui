import { Markdown, visibleWidth } from "@earendil-works/pi-tui";

import { brightenRenderedLine, clampLineWidth, copySkip, cutToWidth, FENCE_MARK, isBlankLine, normalizeLeadingCheckGlyph, RESET, stripAnsi, stripTransientMagicContextTags } from "./ansi";
import { buildParagraphSegments, renderMathBlock, type MarkdownOptions, type MarkdownThemeLike, type ParagraphSegment } from "./math";
import { palette } from "./palette";
import { CachedText, isCodeBoxChromeLine, boxCodeBlocks, type LineCache } from "./text";
import { prefixThinkingLine } from "./thinking";

const listMarker = (marker: string): string => marker.startsWith("- ") ? `◉ ${marker.slice(2)}` : marker;

export function copySafeMarkdownTheme(theme: MarkdownThemeLike): MarkdownThemeLike {
	return { ...theme, link: stripAnsi, linkUrl: stripAnsi, listBullet: (marker) => theme.listBullet(listMarker(marker)) };
}

/** For our paragraphs: fences that boxCodeBlocks finds, and no ### before the smaller headings. Pi styles that prefix by itself, before the text. */
function paragraphTheme(theme: MarkdownThemeLike): MarkdownThemeLike {
	return {
		...theme,
		heading: (text) => /^#{3,6} $/.test(stripAnsi(text)) ? "" : theme.heading(text),
		codeBlockBorder: (text) => FENCE_MARK + theme.codeBlockBorder(text),
	};
}

// Both paragraphs: with a `cache` the message is streaming. It then gives its paragraph every new text, and the Markdown
// inside is kept, as Pi keeps its own. Without one, nothing but the drawn lines stays.

/** The columns before the text: a space, the sign of the paragraph and another space. */
const GUTTER = 3;

function padTextLine(line: string, width: number): string {
	const gap = width - visibleWidth(line);
	return gap > 0 ? line + " ".repeat(gap) : gap < 0 ? cutToWidth(line, width, "") : line;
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

export class DottedParagraph extends CachedText {
	private segments: ParagraphSegment[];
	private readonly markdownTheme: MarkdownThemeLike;
	private readonly options?: MarkdownOptions;
	private readonly cache?: LineCache;

	constructor(text: string, markdownTheme: MarkdownThemeLike, options?: MarkdownOptions, cache?: LineCache) {
		super();
		this.markdownTheme = paragraphTheme(copySafeMarkdownTheme(markdownTheme));
		this.options = options;
		this.cache = cache;
		this.segments = buildParagraphSegments(stripTransientMagicContextTags(text), this.markdownTheme, options);
	}

	setText(text: string): void {
		this.segments = buildParagraphSegments(stripTransientMagicContextTags(text), this.markdownTheme, this.options, this.segments);
		super.invalidate();
	}

	invalidate(): void {
		super.invalidate();
		for (const segment of this.segments) {
			if (segment.kind === "markdown") segment.md.invalidate();
		}
	}

	protected draw(width: number): string[] {
		if (width <= GUTTER) return [clampLineWidth(" ● ", width)];
		const room = width - GUTTER;
		const lines = this.segments.flatMap((segment) => segment.kind === "math"
			? renderMathBlock(segment.raw, room, this.markdownTheme)
			: boxCodeBlocks(segment.md.render(room), room, this.cache));
		const finish = (line: string) => this.cache ? this.cache.get(drawTextLine, line, width) : drawTextLine(line, width);
		let shown = lines, drawn = lines.map(finish);
		if (drawn.some((line) => line.taskStatus)) {
			shown = lines.map(normalizeLeadingCheckGlyph);
			drawn = shown.map(finish);
		}
		const first = drawn.findIndex((line) => line.takesDot);
		return drawn.map((line, index) => index === first ? padTextLine(`${copySkip(" ● ")}${shown[index]}`, width) : line.text);
	}
}

const drawThinkingLine = (line: string, width: number) => clampLineWidth(`${copySkip("   ")}${line}`, width);

export class ThinkingParagraph extends CachedText {
	/** Which run of thinking in the message it is. */
	readonly run: number;
	/** Whether the last drawing left lines out. */
	folded = false;
	private text: string;
	private markdown?: InstanceType<typeof Markdown>;
	private readonly markdownTheme: MarkdownThemeLike;
	private readonly options?: MarkdownOptions;
	private readonly cache?: LineCache;
	private hovered = false;
	private preview = 0;

	constructor(text: string, run: number, markdownTheme: MarkdownThemeLike, options?: MarkdownOptions, cache?: LineCache) {
		super();
		this.run = run;
		this.text = prefixThinkingLine(stripTransientMagicContextTags(text));
		this.markdownTheme = markdownTheme;
		this.options = options;
		this.cache = cache;
	}

	setText(text: string): void {
		this.text = prefixThinkingLine(stripTransientMagicContextTags(text));
		this.markdown?.setText(this.text);
		super.invalidate();
	}

	setHovered(hovered: boolean): void {
		if (this.hovered === hovered) return;
		this.hovered = hovered;
		super.invalidate();
	}

	/** Draw only the last `lines` lines, or all of them for 0. */
	setPreview(lines: number): void {
		if (this.preview === lines) return;
		this.preview = lines;
		super.invalidate();
	}

	invalidate(): void {
		super.invalidate();
		this.markdown = undefined;
	}

	private thinkingMarkdown(): InstanceType<typeof Markdown> {
		const DIM_FG = palette().WORKED_LINE_FG;
		const wrap = (text: string) => `${DIM_FG}${text}`;
		const wrapPlain = (text: string) => wrap(stripAnsi(text));
		// Since 1.11, Pi's theme also says where a link leads and whether to print its target.
		const { resolveLink, showLinkUrls } = this.markdownTheme as any;
		const plainTheme: ConstructorParameters<typeof Markdown>[3] = {
			...{ resolveLink, showLinkUrls },
			heading: wrap, link: wrapPlain, linkUrl: wrapPlain, code: wrap, codeBlock: wrap, codeBlockBorder: wrap, quote: wrap,
			quoteBorder: wrap, hr: wrap, listBullet: wrap, bold: wrap, italic: wrap, strikethrough: wrap, underline: wrap,
			highlightCode: (code: string) => code.split("\n").map(wrap),
		};
		const markdown = new Markdown(this.text, 0, 0, paragraphTheme(plainTheme), { italic: false, color: wrap }, this.options);
		if (this.cache) this.markdown = markdown;
		return markdown;
	}

	protected draw(width: number): string[] {
		const mark = ` ${palette().WORKED_LINE_FG}∴${RESET} `;
		if (width <= GUTTER) return [clampLineWidth(mark, width)];
		const room = width - GUTTER;
		const all = boxCodeBlocks((this.markdown ?? this.thinkingMarkdown()).render(room), room, this.cache);
		const lines = this.preview ? all.slice(-this.preview) : all;
		this.folded = lines.length < all.length;
		const shown = this.hovered ? lines.map(brightenRenderedLine) : lines;
		const first = shown.findIndex((line) => !isBlankLine(line));
		return shown.map((line, index) => {
			if (index !== first) return this.cache ? this.cache.get(drawThinkingLine, line, width) : drawThinkingLine(line, width);
			// The label comes from prefixThinkingLine and is not part of the thought.
			const text = this.folded ? line
				: line.replace(/^((?:\x1b\[[0-9;]*m)*)Thinking: /, (_match, colors: string) => `${colors}${copySkip("Thinking: ")}`);
			return clampLineWidth(`${copySkip(mark)}${text}`, width);
		});
	}
}
