export interface SettingsFile {
	toolBackground?: "default" | "transparent" | "outlines" | "border";
	readOutputMode?: "hidden" | "summary" | "preview";
	searchOutputMode?: "hidden" | "count" | "preview";
	mcpOutputMode?: "hidden" | "summary" | "preview";
	previewLines?: number;
	expandedPreviewMaxLines?: number;
	extraExpandedPreviewMaxLines?: number;
	extraToolOutputExpanded?: boolean;
	groupToolCalls?: boolean;
	bashOutputMode?: "opencode" | "summary" | "preview";
	/**
	 * Short purpose labels on bash rows. `off`: no labels; `model` (default): the model writes them as an
	 * extra bash argument (changes the bash tool and the model's instructions; `true` means this);
	 * `local`: Apple's on-device model writes them on this Mac, without changing anything the model
	 * sees. Applied when the extension loads (pi start or /reload).
	 */
	bashIntent?: boolean | "off" | "model" | "local";
	bashCollapsedLines?: number;
	/** Verbatim script lines shown while bash is running or after failure. Defaults to 0. */
	bashCommandPreviewLines?: number;
	/** Show a small live output preview while tools are still running. Defaults to false. */
	liveToolPreview?: boolean;
	/** Number of live output lines to show while collapsed. Defaults to 5. */
	liveToolPreviewLines?: number;
	diffCollapsedLines?: number;
	/** Diff layout: "auto" (default) picks split only when it fits cleanly; "split" and "unified" force one layout. */
	diffLayout?: "auto" | "split" | "unified";
	diffTheme?: string;
	diffColors?: Record<string, string>;
	/**
	 * When true (default), derive borders, dim text, branch rules, and diff
	 * accents from the active pi theme via `theme.getFgAnsi`/`getBgAnsi`.
	 * Explicit `diffTheme` / `diffColors` always win over theme-derived
	 * defaults so users keep full control.
	 */
	themeAdaptive?: boolean;
	/**
	 * On by default (pi >= 1.4): pi uses its built-in `system` theme, which takes
	 * every color from the terminal's own palette (Ghostty, Rex, ...), and
	 * re-reads that palette when the terminal regains focus so same-kind theme
	 * switches (dark to dark) are picked up too. Set to false, or run
	 * `/cc-theme terminal off`, to keep the theme chosen in pi's /settings.
	 */
	terminalTheme?: boolean;
	/** Pi theme that was active before `terminalTheme` was turned on; restored when it is turned off. */
	terminalThemePrevious?: string;
	/**
	 * Theme color key used for the spinner verb (e.g. "Cooking…"). Defaults
	 * to "borderAccent". Useful when the active theme's accent is overloaded for
	 * borders, headings, or bash mode and the verb should pop differently.
	 * Valid keys are any of the pi theme `ThemeColor` names (e.g. accent,
	 * borderAccent, success, warning, mdHeading, thinkingMedium, bashMode).
	 */
	spinnerVerbColor?: string;
	/**
	 * Theme color key used for the spinner status suffix (the parenthesized
	 * "(thinking · ↓ 10 tokens · 2s)" trailer). Defaults to "muted".
	 */
	spinnerStatusColor?: string;
	/**
	 * Thinking display mode. `live` (default): only the currently-streaming
	 * thinking is expanded; finished thinking collapses to a one-line
	 * `Thought for Xs` row (Ctrl+O still expands it). `full`: thinking always
	 * renders expanded, like stock pi. `latest`: like `live`, but only the latest
	 * assistant message keeps its thinking; earlier ones drop it entirely, and the
	 * tool rows they separated merge into one group.
	 */
	thinkingMode?: "live" | "full" | "latest";
	/** Lines of thinking shown while it streams and Pi folds it, 1 to 20. Anything else (default) shows all of it. */
	thinkingFoldPreviewLines?: number;
}

// Never retain unrelated host settings in renderer callbacks.
const keys = {
	toolBackground: true,
	readOutputMode: true,
	searchOutputMode: true,
	mcpOutputMode: true,
	previewLines: true,
	expandedPreviewMaxLines: true,
	extraExpandedPreviewMaxLines: true,
	extraToolOutputExpanded: true,
	groupToolCalls: true,
	bashOutputMode: true,
	bashIntent: true,
	bashCollapsedLines: true,
	bashCommandPreviewLines: true,
	liveToolPreview: true,
	liveToolPreviewLines: true,
	diffCollapsedLines: true,
	diffLayout: true,
	diffTheme: true,
	diffColors: true,
	themeAdaptive: true,
	terminalTheme: true,
	terminalThemePrevious: true,
	spinnerVerbColor: true,
	spinnerStatusColor: true,
	thinkingMode: true,
	thinkingFoldPreviewLines: true,
} satisfies Record<keyof SettingsFile, true>;

export function pluginSettings(raw: object): SettingsFile {
	return Object.fromEntries(Object.entries(raw).filter(([key]) => Object.hasOwn(keys, key)));
}
