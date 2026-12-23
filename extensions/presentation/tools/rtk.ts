import type { Theme } from "@earendil-works/pi-coding-agent";

import { trimOldestEntries, withoutControls } from "../ansi";
import type { RowContext } from "../row-state";
import { currentConfig, type SessionConfig } from "../../session/config";

// RTK is an extension that rewrites bash commands. It tells only the user, in a notice that does not say which call it
// is about, so the row has to find its rewrite by comparing commands.

export interface RtkRewrite {
	original: string;
	rewritten: string;
}

/** Calls remembered per session. Nothing says when one is no longer needed. */
const MAX_CALLS = 256;
const MAX_PENDING = 20;

const RTK_STATE = Symbol.for("pi-claude-code-ui:rtk:v1");
class RtkState {
	readonly rows = new WeakMap<object, RtkRewrite>();
	/** By call id: the commands as the model sent them, and the rewrites found. */
	readonly originals = new Map<string, string>();
	readonly rewrites = new Map<string, RtkRewrite>();
	/** Notices whose call is not known yet. */
	readonly pending: RtkRewrite[] = [];
}

const rtkState = (config: SessionConfig & { [RTK_STATE]?: RtkState }): RtkState => config[RTK_STATE] ??= new RtkState();

function keep<T>(map: Map<string, T>, id: string, value: T): void {
	map.set(id, value);
	trimOldestEntries(map, MAX_CALLS);
}

export const rememberCommand = (config: SessionConfig, id: string, command: string): void => keep(rtkState(config).originals, id, command);

const oneLine = (command: string): string => command.replace(/\s+/g, " ").trim();

/** A notice may show only the beginning of a command. */
function isSameCommand(command: string, noticed: string): boolean {
	const full = oneLine(command), shown = oneLine(noticed);
	if (!full || !shown) return false;
	return shown.endsWith("…") ? full === shown || full.startsWith(shown.slice(0, -1)) : full.startsWith(shown) || shown.startsWith(full);
}

export function parseRtkNotice(message: string): RtkRewrite | undefined {
	const lead = "RTK rewrite:", arrow = message.indexOf("->", lead.length);
	if (!message.startsWith(lead) || arrow < 0) return undefined;
	const original = withoutControls(message.slice(lead.length, arrow)).trim();
	const rewritten = withoutControls(message.slice(arrow + 2)).trim();
	return original && rewritten ? { original, rewritten } : undefined;
}

export function rememberRewrite(config: SessionConfig, rewrite: RtkRewrite): void {
	const { originals, rewrites, pending } = rtkState(config);
	const id = [...originals].reverse().find(([, command]) => isSameCommand(command, rewrite.original))?.[0];
	if (id) return keep(rewrites, id, rewrite);
	pending.push(rewrite);
	if (pending.length > MAX_PENDING) pending.shift();
}

/** How RTK changed the command of this row, if it did. */
export function rtkRewriteOf({ toolCallId: id, state: row }: RowContext, args: any): RtkRewrite | undefined {
	const config = currentConfig();
	if (!config || !id) return undefined;
	const { rows, originals, rewrites, pending } = rtkState(config);
	let rewrite = rows.get(row) ?? rewrites.get(id);
	if (!rewrite) {
		const original = originals.get(id), current = typeof args?.command === "string" ? args.command : "";
		const index = pending.findIndex((notice) => (original && isSameCommand(original, notice.original))
			|| isSameCommand(current, notice.rewritten) || isSameCommand(current, notice.original));
		if (index !== -1) [rewrite] = pending.splice(index, 1);
		// Without a notice the two commands still tell.
		else if (original && current && oneLine(original) !== oneLine(current)) rewrite = { original, rewritten: current };
		if (!rewrite) return undefined;
		keep(rewrites, id, rewrite);
	}
	rows.set(row, rewrite);
	return rewrite;
}

export function formatRtkRewrite({ original, rewritten }: RtkRewrite, theme: Theme): string {
	return [
		theme.fg("muted", "RTK rewrite"),
		`${theme.fg("muted", "original :")} ${theme.fg("dim", original)}`,
		`${theme.fg("muted", "rewritten:")} ${theme.fg("dim", rewritten)}`,
	].join("\n");
}
