import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createBashToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BundledLanguage } from "shiki";

import type { ParsedDiff } from "../diff/lines";
import { requestedArguments } from "../host/base-tools";
import { changesNamedFiles, detectBashFileEdit, directoryOf, expandHome, resolveBashEditPath, type BashFileEdit } from "../shared/bash-file-edit";
import { readTextSnapshot } from "./write-record";

/** One file a command changed, as found on disk before and after it. */
export interface BashFileChange {
	/** As written in the command. */
	path: string;
	target: string;
	/** null: there was no file. */
	before: string | null;
	after: string;
}

/** What is saved of a changed file, for its row. */
export interface BashFileEditRecord {
	/** As written in the command. */
	path: string;
	created: boolean;
	diff: ParsedDiff;
	language?: BundledLanguage;
}

/** What recordBash adds to the details of a finished command that looks like a file edit. */
export interface BashRecordDetails {
	/** false: it did something else, and must not be drawn as one. Missing: not run by us, or failed before it could tell. */
	fileEdits?: BashFileEditRecord[] | false;
	/** Files that may or may not have changed. */
	fileEditsUnknown?: string[];
}

/** One file, and all files of one command: their texts from before it are kept until it ends, and those from after it until they are compared. */
const MAX_SNAPSHOT_BYTES = 1_000_000;
const MAX_COMMAND_BYTES = 10_000_000;

function commandReader() {
	let left = MAX_COMMAND_BYTES;
	return (path: string) => readTextSnapshot(path, Math.min(MAX_SNAPSHOT_BYTES, left), (read) => { left -= read; });
}

const PURPOSE = "in the user's current language. Do not include credentials, secrets, or command output.";

/**
 * Whether bash goes elsewhere. When `cd` fails, it stays where it is. In a path, `..` leaves the folder a symbolic
 * link points to; after `cd`, the one bash believes to be in, which is $PWD if that is the same place.
 */
async function leadsElsewhere(cwd: string, edit: BashFileEdit, path: string): Promise<boolean> {
	const steps = edit.cd ? expandHome(edit.cd).split("/") : [];
	// Bash also needs each folder that a `..` leaves again: the first one of `missing/../here`.
	const folders = edit.cd ? [directoryOf(cwd, edit), ...steps.flatMap((step, i) => step === ".." ? resolve(cwd, steps.slice(0, i).join("/")) : [])] : [];
	for (const folder of folders) if (!await stat(folder).then((entry) => entry.isDirectory(), () => false)) return true;
	if (steps.includes("..")) {
		const { PWD } = process.env, real = await canonical(cwd);
		const start = PWD && isAbsolute(PWD) && await canonical(PWD) === real ? PWD : real;
		if (await canonical(directoryOf(start, edit)) !== await canonical(directoryOf(cwd, edit))) return true;
	}
	const given = expandHome(path);
	if (!given.split("/").includes("..")) return false;
	return await canonical(isAbsolute(given) ? given : `${directoryOf(cwd, edit)}/${given}`) !== await canonical(resolveBashEditPath(cwd, edit, path));
}

// Commands of all sessions here that are changing a file, so none claims what another did.
const key = Symbol.for("pi-claude-code-ui:bash-targets:v1");
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Set<Set<string>>> };
const running = shared[key] ??= new Map();

async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return realpath(dirname(path)).then((dir) => join(dir, basename(path)), () => path);
	}
}

async function watchFiles(cwd: string, edit: BashFileEdit) {
	// A command may name one file as a.txt and by its full path.
	const named = new Map<string, string>();
	for (const path of edit.paths) {
		const target = resolveBashEditPath(cwd, edit, path);
		if (!named.has(target)) named.set(target, path);
	}
	const files = await Promise.all([...named].map(async ([target, path]) => ({ path, target, id: await canonical(target), before: undefined as string | null | undefined })));
	const conflicts = new Set<string>();
	for (const { id } of files) {
		const others = running.get(id) ?? new Set();
		if (!others.has(conflicts)) for (const other of others) {
			other.add(id);
			conflicts.add(id);
		}
		running.set(id, others.add(conflicts));
	}
	const readBefore = commandReader();
	for (const file of files) if (!conflicts.has(file.id)) file.before = await readBefore(file.target);
	return {
		async changes() {
			const changed: BashFileChange[] = [], unknown: string[] = [], readAfter = commandReader();
			for (const { path, target, id, before } of files) {
				const after = before === undefined || conflicts.has(id) ? undefined : await readAfter(target);
				// The path may not be the file bash wrote to: a missing one is not "unchanged".
				if (before === undefined || typeof after !== "string" || conflicts.has(id)) unknown.push(path);
				else if (before !== after) changed.push({ path, target, before, after });
			}
			return { changed, unknown };
		},
		release() {
			for (const { id } of files) {
				const others = running.get(id);
				others?.delete(conflicts);
				if (others?.size === 0) running.delete(id);
			}
		},
	};
}

/** Pi's own bash, with its shell path and prefix. It may take a purpose, and a command that only changes files is seen to do so. */
export function recordBash(definition: ToolDefinition<any, any>, cwd: string, { purpose, plain, onRun, describe }: {
	/** Ask the model for a purpose with each command. */
	purpose: boolean;
	plain: () => boolean;
	/** A command is starting; `command` is the one its row shows. */
	onRun(command: string, ctx: any): void;
	describe(changes: BashFileChange[]): BashFileEditRecord[];
}): ToolDefinition<any, any> {
	const { parameters } = definition;
	if (parameters !== createBashToolDefinition(cwd).parameters || !parameters.properties?.command) throw new Error("not Pi's bash");
	// A Pi that has the field itself also reads it.
	const added = purpose && !("displaySummary" in parameters.properties);
	return {
		...definition,
		...(added && {
			promptGuidelines: [...definition.promptGuidelines ?? [], `When calling bash, include displaySummary: a concise user-facing purpose ${PURPOSE}`],
			parameters: { ...parameters, properties: { ...parameters.properties,
				displaySummary: { type: "string", description: `Concise user-facing purpose for this command, ${PURPOSE}` } } },
		}),
		async execute(id, given, signal, onUpdate, ctx) {
			let params = given as { command: string; displaySummary?: string };
			if (added) {
				const { displaySummary: _, ...own } = params;
				params = own;
			}
			let shown: BashFileEdit | undefined;
			let files: Awaited<ReturnType<typeof watchFiles>> | undefined;
			try {
				const asked = requestedArguments(ctx, id)?.command ?? params.command;
				if (typeof asked === "string") {
					onRun(asked, ctx);
					shown = detectBashFileEdit(asked);
				}
				if (shown && !signal?.aborted && isDeepStrictEqual(shown, detectBashFileEdit(params.command)) && changesNamedFiles(shown, plain)) {
					const from = ctx?.cwd || cwd, { paths } = shown;
					const elsewhere = await Promise.all(paths.map((path) => leadsElsewhere(from, shown!, path)));
					if (!elsewhere.includes(true)) files = await watchFiles(from, shown);
				}
			} catch { /* The command runs all the same; its row stays an ordinary one. */ }
			try {
				const result = await definition.execute(id, params, signal, onUpdate, ctx);
				if (!shown) return result;
				try {
					let recorded: BashRecordDetails = { fileEdits: false };
					if (files) {
						const { changed, unknown } = await files.changes();
						recorded = { fileEdits: describe(changed), ...(unknown.length > 0 && { fileEditsUnknown: unknown }) };
					}
					return { ...result, details: { ...result.details, ...recorded } };
				} catch {
					return result;
				}
			} finally {
				files?.release();
			}
		},
	};
}
