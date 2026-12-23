import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import type { DRAWN, ON_SCREEN } from "./components";
import type { WholeDiff } from "./diff-view";
import type { ROW_DIFFS } from "./diff-window";
import type { TOOL_RUN, ToolStatus } from "./tool-row";
import type { ApplyPatchPreview } from "./tools/apply-patch";
import type { EditDetails, EditView } from "./tools/edit";
import type { ParsedDiff } from "../diff/lines";
import type { BashRecordDetails } from "../execution/bash-record";
import type { EditPreview } from "../execution/edit-record";
import type { WriteDetails } from "../execution/write-record";
import type { AnimatedRow } from "../session/tool-animation";

/** What our renderers keep in the state Pi has for each row. bind.ts hands results to them there. */
export interface RowState extends AnimatedRow {
	[DRAWN]?: true;
	[ON_SCREEN]?: true;
	[TOOL_RUN]?: symbol | false;
	[ROW_DIFFS]?: () => WholeDiff[];
	_toolStatus?: ToolStatus;
	/** The tool itself did not fail, but its result says that what it ran did. */
	_failed?: boolean;
	_agentBreathe?: boolean;
	_liveLineCount?: number;
	/** The result that was counted. */
	_liveLineCountSource?: unknown;
	/** The summary of the call, and whether it was made from all of its arguments. */
	_callSummary?: string;
	/** The palette epoch its colors are from. */
	_callSummaryComplete?: number;
	_bashHeadline?: string;
	_bashHeadlineComplete?: number;

	// The details of a finished call. They may come from a session file.
	_bashResult?: BashRecordDetails;
	_writeResult?: WriteDetails;
	_editResult?: EditDetails;

	_endedAtMs?: number;
	/** What codemode says about itself. */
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
	/** Since Pi 1.1. */
	durationMs?: number;
};
