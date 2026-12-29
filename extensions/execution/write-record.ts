import { constants } from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import { createWriteToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BundledLanguage } from "shiki";

import type { ParsedDiff } from "../diff/lines";

export interface WriteRecord {
	/** Where and what Pi really wrote; an extension may have changed both. */
	path: string;
	content: string;
	/** Text it replaced; null: there was no file; undefined: unknown, so nothing may be claimed. */
	before: string | null | undefined;
}

/** What is saved with a finished write. Sessions keep it: what is read back may come from an earlier version, or from anyone. */
export interface WriteDetails {
	/** `written`: nothing is known of what was there before. */
	_type?: "new" | "diff" | "noChange" | "written";
	filePath?: string;
	/** Where and what was really written, if that is not what the call says. */
	writtenPath?: string;
	content?: string;
	/** Of all that was written: `content` may be cut. */
	lines?: number;
	diff?: ParsedDiff;
	language?: BundledLanguage;
}

const MAX_SNAPSHOT_BYTES = 5_000_000;

/**
 * Regular UTF-8 text files only. Never throws: a file Pi can write is written whether or not we can read it.
 * `onRead` gets the bytes read, also of a file that turns out not to be text.
 */
export async function readTextSnapshot(path: string, limit = MAX_SNAPSHOT_BYTES, onRead?: (bytes: number) => void): Promise<string | null | undefined> {
	let handle;
	try {
		// Only opening a FIFO already takes what its writer sends. The flag, unknown to Windows, is for one that appears just now.
		if (!(await stat(path)).isFile()) return undefined;
		handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const opened = await handle.stat();
		if (!opened.isFile() || opened.size > limit) return undefined;
		// The size may change meanwhile; one more byte tells.
		const buffer = Buffer.alloc(opened.size + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
			onRead?.(bytesRead);
		}
		if (length !== opened.size) return undefined;
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
		return text.includes("\0") ? undefined : text;
	} catch (error) {
		return !handle && (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Pi's own Write, except that its file operations also look at the target. They run inside Pi's
 * queue for that file, so parallel writes to it each see what they replace.
 */
export function recordWrites(definition: ToolDefinition<any, any>, cwd: string,
	describe: (record: WriteRecord, id: string, params: any, ctx: unknown) => WriteDetails | undefined): ToolDefinition<any, any> {
	// The schema object is shared by every native definition, and by no other tool. This one is made anew below, so
	// it must also not have been wrapped by someone else.
	const native = createWriteToolDefinition(cwd);
	if (definition.parameters !== native.parameters || String(definition.execute) !== String(native.execute)) throw new Error("not Pi's write");
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			let record: WriteRecord | undefined;
			const write = createWriteToolDefinition(cwd, { operations: {
				async mkdir(dir) { await mkdir(dir, { recursive: true }); },
				async writeFile(path, content) {
					let before = await readTextSnapshot(path);
					if (signal?.aborted) throw new Error("Operation aborted");
					// Through another link the same new file is in another queue: only the write that creates it may say so.
					if (before === null) {
						try {
							await writeFile(path, content, { encoding: "utf-8", flag: "wx" });
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
							if (signal?.aborted) throw new Error("Operation aborted");
							before = undefined;
						}
					}
					if (before !== null) await writeFile(path, content, "utf-8");
					record = { path, content, before };
				},
			} });
			const result = await write.execute(id, params as { path: string; content: string }, signal, onUpdate, ctx);
			try {
				const details = record && describe(record, id, params, ctx);
				if (details) return { ...result, details: { ...result.details as object | undefined, ...details } };
			} catch { /* The file is written; the row only lacks its diff. */ }
			return result;
		},
	};
}
