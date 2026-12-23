import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import type { DRAWN, ON_SCREEN } from "./components";
import type { WholeDiff } from "./diff-view";
import type { ROW_DIFFS } from "./diff-window";
import type { TOOL_RUN } from "./tool-row";
import type { ApplyPatchPreview } from "./tools/apply-patch";
import type { EditDetails, EditView } from "./tools/edit";
import type { BashRowDetails } from "./tools/shell";
import type { WriteDetails } from "./tools/write";
import type { ParsedDiff } from "../diff/lines";
import type { EditPreview } from "../execution/edit-record";
import type { AnimatedRow } from "../session/tool-animation";

/** What our renderers keep in the state Pi has for each row. bind.ts hands results to them there. */
export interface RowState extends AnimatedRow {
	[DRAWN]?: true;
	[ON_SCREEN]?: true;
	[TOOL_RUN]?: symbol | false;
	[ROW_DIFFS]?: () => WholeDiff[];
	_toolStatus?: "pending" | "success" | "error" | "idle";
	/** The tool itself did not fail, but its result says that what it ran did. */
	_failed?: boolean;
	_agentBreathe?: boolean;
	_liveLineCount?: number;
	/** The result that was counted. */
	_liveLineCountSource?: unknown;
	/** The summary of the call, and whether it was made from all of its arguments. */
	_callSummary?: string;
	_callSummaryComplete?: true;
	_bashHeadline?: string;
	_bashHeadlineComplete?: true;

	// The details of a finished call. They may come from a session file.
	_bashResult?: BashRowDetails;
	_writeResult?: WriteDetails;
	_editResult?: EditDetails;

	_bashEndedAtMs?: number;
	_wallTimeMs?: number;
	_intentRedraw?: () => void;
	_editPreview?: EditPreview;
	_editView?: EditView;
	_editSource?: { args: unknown; finished: EditDetails | undefined };
	_newFile?: { content: string; diff: ParsedDiff };
	_applyPatch?: { text: string; epoch: number; preview: ApplyPatchPreview };
	_script?: { key: string; lines: string[] };
}

/** Pi's ToolRenderContext, which it does not export by name. */
type HostContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

export type RowContext = Omit<HostContext, "state" | "args" | "durationMs"> & {
	state: RowState;
	/** From the model: they may be anything, and incomplete. */
	args: any;
	/** Since Pi 1.10. */
	durationMs?: number;
};
