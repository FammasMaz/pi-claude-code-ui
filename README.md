# pi-claude-code-ui

[![npm](https://img.shields.io/npm/v/pi-claude-code-ui?color=cb6d3d&label=npm)](https://www.npmjs.com/package/pi-claude-code-ui)
[![license](https://img.shields.io/npm/l/pi-claude-code-ui?color=8a8a8a)](https://www.npmjs.com/package/pi-claude-code-ui)

A Claude Code style interface for [pi](https://github.com/earendil-works/pi). Tool calls fold into one-line summaries, every edit shows a syntax-highlighted diff, the spinner says what pi is doing, and the colors come from your terminal theme.

![pi with pi-claude-code-ui fixing a failing test](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/demo.gif)

```bash
pi install npm:pi-claude-code-ui
```

Needs pi 1.0.1 or newer. The package was called `pi-claude-style-tools` before 1.0.69.

To go back to an earlier version, put it in place of this one, for example `npm:pi-claude-code-ui@1.0.119`, and restart pi. Sessions open in either version without conversion. Do not enable two versions at once.

## Tool calls

Consecutive tool calls collapse into one sentence, such as `Read 2 files, ran 1 shell command`. While they run, the row reads `Reading 2 files, running 1 shell command… · 3s` and shows the call in progress below it. A failed call turns the dot red and adds `· 1 failed`.

Click a row (in pi's fullscreen mode) or press `Ctrl+O` to see every call and its output, as far as the [output modes](#tool-output) show it. `Ctrl+Shift+O` raises the preview limits for long outputs. A row stays where you clicked it, and the view scrolls only as far as needed to show what opened.

An open row shows up to `expandedPreviewMaxLines` lines of output, or of all its diffs together, 4000 by default. Click its `… (N more diff lines)` (in fullscreen mode) to see that diff in a window of its own, or use `/cc-tools diff`. Of one call the extension saves up to 20,000 diff lines and 2 million characters; a longer diff says how many changed lines are missing. A `write` over a file of more than 5 MB shows what was written, without a diff.

In pi's regular mode the file names in tool rows are links. Your terminal opens them with its own key and click, such as `Command`.

![Clicking a grouped row and a thinking row to expand them](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/click-to-expand.gif)

Built-in tools (`read`, `bash`, `powershell`, `grep`, `find`, `ls`, `edit`, `write`), MCP tools, OpenAI-style tools such as `apply_patch`, `webfetch` and `web_search`, and other custom tools use the same row layout. Only a custom tool that draws its call, its result and its own frame keeps its look, unless it is an MCP tool or one this extension has a row for, such as `web_search`.

## Code Mode

A Code Mode script is one row: the first line of the script and what it did, or the first line it printed when it called no tool.

```
● Codemode const files = await tools.grep({ pattern: "TODO", path: "src" });
  └ Searched 1 pattern, read 2 files, ran 1 shell command · 1 failed (ctrl+o to toggle)
```

Open it for the highlighted script, every call with its status and time, and the output. Model calls show their cost.

## Other packages

These packages' tools show their results in the row, instead of a line count:

| Package | Row shows |
| --- | --- |
| [pi-subagents](https://www.npmjs.com/package/pi-subagents) | Each agent's status, current tool, tool uses, tokens and time |
| [@tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) | The same, plus its Agents panel (see [Subagents](#subagents)) |
| [@juicesharp/rpiv-ask-user-question](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question) | Your answers |
| [@juicesharp/rpiv-todo](https://www.npmjs.com/package/@juicesharp/rpiv-todo) | The task that changed, or the list with progress |
| [pi-background-tasks](https://www.npmjs.com/package/pi-background-tasks) | The task id and its log file |

## Diffs

`edit` and `write` show the change as a diff with syntax highlighting and word-level marks. Several edits to one file are listed one after the other. On wide terminals the diff can also use a side-by-side layout.

![A two-part edit shown as a diff](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/edit-diff.png)

Shell commands that only change files are drawn the same way. `sed -i`, `perl -pi`, heredocs (`cat > file <<EOF`, `tee`) and `echo … > file` show up as `Edit (sed) pyproject.toml` or `Create (heredoc) CHANGELOG.md`, with a diff of what actually changed on disk. The command runs unchanged and the model sees its normal output. Anything ambiguous, like a pipe or a variable, stays a regular bash row, and so does every command when pi runs something other than plain bash (`shellCommandPrefix`, another `shellPath`, `BASH_ENV`). When two commands change the same file at once, neither claims a diff.

![sed and heredoc commands shown as edits](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/shell-edits.png)

## Spinner

While a tool runs, the working line names it: `Running npm test…`, `Reading stats.py…`, `Searching for TODO…`, `Waiting for agent: Find edge cases…`. While the model thinks, it shows a playful verb instead. The token count covers everything the model writes for the request, including thinking and tool arguments, and counts up smoothly as text streams in.

![The working line during a run](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/spinner.gif)

## Bash labels

With labels on, a bash row shows what the command is for instead of the command itself: `Bash Run the test suite` rather than `Bash python3 -m unittest -q 2>&1 | tail -4`. The label is plain text, so it reads differently from a command. Click the row or press `Ctrl+O` to see the command and its output.

![Labelled bash rows, and one clicked open to show its command](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/bash-labels.gif)

`/cc-tools intent` picks where labels come from:

- `model` (default since 1.0.112): the model writes the label as an extra argument of each bash call. This adds a field to the bash tool and a line to the model's instructions. There is no extra request; the label costs a few output tokens on each call. Set `"bashIntent": "off"` (or run `/cc-tools intent off`) to go back to plain commands.
- `local`: Apple's on-device model writes the label on your Mac, so nothing the model sees changes. It needs macOS 26 or newer on Apple silicon with Apple Intelligence turned on, and the Xcode command line tools for a one-time build of a small helper. The row shows the command until the label arrives, about 0.3 to 0.6 seconds after the command starts. Labels are cached, so a resumed session shows them without asking again. Only sessions with a UI ask for labels: commands run by `pi -p` show as they are when you resume that session. The model sees the command, never its output; it is told not to repeat secrets, which is no guarantee, so the cache can only be read by you.

A trusted project can set its own `bashIntent`. The choice applies on the next start or after `/reload`, because the model mode changes the bash tool itself. Collapsed groups show only the sentence summary; expand a group to see each command's label.

## Thinking

By default (`live`), thinking is shown while it streams and then collapses to `Thought for 3s`. Click the row to read it again.

`/cc-tools thinking latest` goes further: only the latest message keeps its thinking. Earlier messages drop it, so the tool calls that thinking used to separate merge into one row. This changes only what is drawn; the thinking stays in the session and in the model's context. `/cc-tools thinking full` keeps every thinking block expanded, as stock pi does.

![The same session in live and latest thinking modes](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/thinking-modes.png)

## Colors from your terminal

The extension switches pi to its built-in `system` theme, which builds all of pi's colors from the palette your terminal reports. It works in Ghostty, Rex, kitty, WezTerm and other terminals that answer color queries. pi follows light and dark switches on its own. Terminals send nothing when you switch between two dark themes (or two light ones), so the extension also re-reads the palette whenever the terminal window regains focus.

![pi following the terminal through six themes](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/terminal-themes.gif)

The extension's own colors follow the active theme as well. Diff code uses the theme's syntax colors, diff backgrounds are tinted from the theme's added and removed colors, and connectors keep the same faint contrast on any background.

Your previous theme is saved when the extension switches. `/cc-theme terminal off` restores it and keeps it, and `pi --use-theme <name>` still picks the theme for a single run.

## Subagents

With [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents), `Agent` calls get the same treatment. Parallel agents fold into `Launching 2 agents…`, the spinner names the agent it is waiting for, and the expanded row shows each agent's tool uses, tokens, time and result. Completion notices and the Agents panel use the same dots and connectors as tool rows.

![Two agents reviewing a project](https://raw.githubusercontent.com/FammasMaz/pi-claude-code-ui/master/docs/media/subagents.gif)

## Smaller things

- Past prompts are a single highlighted line starting with `❯`, and the input line gets the same marker.
- In pi's fullscreen mode, selecting text copies only the text: code box borders, the indent pi adds to code, and the `●`, `❯` and `∴` markers in front of replies, prompts and thinking stay out of the clipboard. In regular mode the terminal does the copying, so it copies what is on screen.
- LaTeX math in replies is shown with Unicode symbols.
- RTK command rewrites appear as a muted `(RTK)` badge on the bash row.
- `apply_patch` calls show their parsed patch as a diff before they run.

## Commands

| Command | What it does |
| --- | --- |
| `/cc-tools` | Open the settings panel; `/cc-tools status` prints the current settings instead |
| `/cc-tools outlines`, `transparent`, `default` | Tool row style: rules around each tool, no rules (default), or pi's own backgrounds |
| `/cc-tools group on`, `off`, `toggle` | Fold consecutive tool calls into one row |
| `/cc-tools thinking live`, `full`, `latest` | How finished thinking is shown |
| `/cc-tools thinking preview 5`, `off` | While thinking streams, show only its last 1–20 lines; click it to see all of it. Applies while pi hides thinking (`Ctrl+T`) and the mode is `live` or `latest` |
| `/cc-tools live on`, `off`, `toggle` | Show the latest output lines while a tool runs |
| `/cc-tools intent off`, `model`, `local`, `status` | Where bash labels come from; applies after `/reload` |
| `/cc-tools detail on`, `off`, `toggle` | Higher preview limits, same as `Ctrl+Shift+O` |
| `/cc-tools diff` | Open the latest diff in full, over the transcript. `←` and `→` go to the other diffs, `Esc` closes it |
| `/cc-theme terminal on`, `off`, `status` | Follow the terminal's colors, or go back to your previous theme |
| `/cc-theme on`, `off`, `toggle`, `status` | Derive the extension's colors from the pi theme, or use a fixed Claude palette |
| `/cc-spinner preview` | Show the theme colors available for the spinner |
| `/cc-spinner verb <key>`, `status <key>`, `reset` | Recolor the spinner's verb or its status text |

Commands save only the changed keys to your user settings. Visual preferences take effect in the current session. Bash label changes require `/reload` or a restart.

## Settings

Pi reads user settings from `$PI_CODING_AGENT_DIR/settings.json` (by default `~/.pi/agent/settings.json`). In trusted projects, `.pi/settings.json` overrides user settings at startup and on `/reload`, including preferences changed by commands. Untrusted project settings are ignored. Reload after editing files manually. The values below are the defaults.

```json
{
  "toolBackground": "transparent",
  "groupToolCalls": true,
  "thinkingMode": "live",
  "thinkingFoldPreviewLines": 0,
  "terminalTheme": true,
  "themeAdaptive": true,
  "readOutputMode": "preview",
  "searchOutputMode": "preview",
  "mcpOutputMode": "preview",
  "bashOutputMode": "opencode",
  "bashIntent": "model",
  "previewLines": 8,
  "expandedPreviewMaxLines": 4000,
  "extraExpandedPreviewMaxLines": 12000,
  "extraToolOutputExpanded": false,
  "bashCollapsedLines": 10,
  "bashCommandPreviewLines": 0,
  "liveToolPreview": false,
  "liveToolPreviewLines": 5,
  "diffCollapsedLines": 24,
  "diffLayout": "auto"
}
```

The screenshots on this page use `"toolBackground": "transparent"`.

### Layout

| Setting | Default | Description |
| --- | --- | --- |
| `toolBackground` | `transparent` | `transparent` draws no rules, `outlines` draws a rule above and below each tool (`border` also works), `default` keeps pi's tool backgrounds |
| `groupToolCalls` | `true` | Fold consecutive tool calls into one row |
| `thinkingMode` | `live` | `live` collapses finished thinking to `Thought for Xs`, `full` keeps it expanded, `latest` hides it in all but the latest message |
| `thinkingFoldPreviewLines` | `0` | Last lines of thinking to show while it streams and pi hides thinking, 1 to 20; `0` shows all of it |
| `previewLines` | `8` | Entries of a collapsed list, such as the agents of a `subagent` call |
| `expandedPreviewMaxLines` | `4000` | Line limit when a row is expanded |
| `extraExpandedPreviewMaxLines` | `12000` | Line limit in `Ctrl+Shift+O` mode |
| `extraToolOutputExpanded` | `false` | Start in `Ctrl+Shift+O` mode |

### Tool output

| Setting | Values | Default |
| --- | --- | --- |
| `readOutputMode` | `hidden`, `summary`, `preview` | `preview` |
| `searchOutputMode` | `hidden`, `count`, `preview` | `preview` |
| `mcpOutputMode` | `hidden`, `summary`, `preview` | `preview` |
| `bashOutputMode` | `opencode`, `summary`, `preview` | `opencode` |

For `read`, searches (`grep`, `find`, `ls`) and MCP tools, `preview` shows one line that opens to the output, `summary` or `count` only that line, and `hidden` nothing. An error from `read` or a search always shows, and so does a note that the model does not support images. A bash row opens to its output in every mode. In an HTML export pi shows `read` and `ls` in full, and a hidden row keeps its one line.

| Setting | Default | Description |
| --- | --- | --- |
| `bashIntent` | `model` (since 1.0.112) | Labels on bash rows in place of the command. `model` (the model writes them; changes the bash tool and its instructions), `local` (Apple's on-device model writes them on this Mac), or `off` for plain commands as before 1.0.112. `true` means `model`. Applies on the next start or `/reload` |
| `bashCollapsedLines` | `10` | Output lines shown for a collapsed bash row |
| `bashCommandPreviewLines` | `0` | Lines of a multi-line command shown under a running or failed bash row. `Ctrl+O` shows the command up to `expandedPreviewMaxLines` |
| `liveToolPreview` | `false` | Show the latest output lines under a running tool |
| `liveToolPreviewLines` | `5` | Lines in that live preview |
| `diffCollapsedLines` | `24` | Lines shown of a closed `write` or `bash` diff; `edit` and `apply_patch` show 32, or 60 for all their changes together |
| `diffLayout` | `auto` | `auto` uses the side-by-side layout only when it fits, `split` uses it whenever both sides fit, `unified` always stacks |

### Colors

| Setting | Default | Description |
| --- | --- | --- |
| `terminalTheme` | `true` | Use pi's `system` theme, built from the terminal's palette |
| `themeAdaptive` | `true` | Derive diff colors, connectors and the spinner from the active pi theme. `false` keeps a fixed Claude palette |
| `diffTheme` | unset | A [Shiki theme](https://shiki.style/themes) for diff code, such as `github-dark`, or one of the presets `default`, `midnight` and `neon`, which color the rows. Unset uses the pi theme's syntax colors |
| `diffColors` | unset | Override individual diff colors |
| `spinnerVerbColor` | `borderAccent` | Theme color of the spinner's verb |
| `spinnerStatusColor` | `muted` | Theme color of the spinner's status text |

With `themeAdaptive` on, colors come from these pi theme tokens:

| Element | Source |
| --- | --- |
| Diff code | the theme's `syntax*` colors, the same ones pi uses for code blocks |
| Diff markers and backgrounds | `toolDiffAdded` and `toolDiffRemoved`, tinted over the terminal background |
| Connectors (`├ └ │`) | the terminal background blended toward its text color, to a 2:1 contrast |
| Outlines, `Thought for Xs`, `Turn took Ns` | the same, to a 5.1:1 contrast |
| Light or dark variants | pi's own `theme.appearance` |

## Notes

The extension draws tool rows through pi's `registerToolRenderer`. Tools from other extensions keep running as registered.

Which tools are on is up to pi, which starts with `read`, `bash`, `edit` and `write`. To add search and listing, use `"defaultTools": ["+grep", "+find", "+ls"]` in `settings.json`. If you already have a tool list, add only the names you want to that list instead of replacing it.

## Credits

This project builds on the work of:

- [@heyhuynhgiabuu/pi-pretty](https://github.com/buddingnewinsights/pi-pretty) by [huynhgiabuu](https://github.com/buddingnewinsights): syntax-highlighted file reads, colored bash output and tree-view directory listings
- [@heyhuynhgiabuu/pi-diff](https://github.com/buddingnewinsights/pi-diff) by [huynhgiabuu](https://github.com/buddingnewinsights): the Shiki diff renderer with word-level changes in split and unified views
- [pi-tool-display](https://github.com/MasuRii/pi-tool-display) by [MasuRii](https://github.com/MasuRii): compact tool rows, diff display and output truncation
- [pi-polish](https://github.com/Pringled/pi-extensions/tree/main/packages/pi-polish) by [Thomas van Dongen](https://github.com/Pringled): the one-sentence tool groups, the activity spinner and the `❯` prompt markers follow its design
