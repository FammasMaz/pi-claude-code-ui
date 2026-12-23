import { lstat } from "node:fs/promises";
import { createEditToolDefinition, createLsToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { savedDiffBudget } from "../diff/lines";
import { changes, editKey, locateEdits, MAX_SEARCHED, normalizeToLf, type EditInput, type SavedEditPreview } from "../diff/locate";
import { requestedArguments } from "../host/base-tools";
import { readTextSnapshot } from "./write-record";

/** What a row shows before its edit has run; null: the file does not hold the old text once. */
export interface EditPreview {
	key: string;
	lines: SavedEditPreview[] | null;
}

/** One file, everything in one message, and how long the tools may be kept waiting for it. */
const MAX_PREVIEW_BYTES = 1_000_000;
const MAX_MESSAGE_BYTES = 5_000_000;
const MAX_WAIT_MS = 500;

function editInput(definition: ToolDefinition<any, any>, args: unknown): EditInput | undefined {
	// Preparing may change its argument, which belongs to the session.
	const input = definition.prepareArguments!(structuredClone(args)) as EditInput;
	return typeof input?.path === "string" && Array.isArray(input.edits) && input.edits.length > 0
		&& input.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit.newText === "string") ? input : undefined;
}

/**
 * Where Pi looks for the file a path names, in that order; write creates the first. The rules differ between Pi versions.
 * Its ls follows the same ones as its edit, but does not wait for other tools that are writing.
 */
async function placesOf(path: string, cwd: string): Promise<string[]> {
	const places: string[] = [];
	const unused = () => { throw new Error("nothing exists"); };
	const ls = createLsToolDefinition(cwd, { operations: { exists: (place) => { places.push(place); return false; }, stat: unused, readdir: unused } });
	await ls.execute("", { path }, undefined, undefined, undefined as any).catch(() => {});
	return places;
}

/** Find the edits of a finished message in their files, before any of its tools runs. */
export async function previewEdits(content: any[], definition: ToolDefinition<any, any>, cwd: string): Promise<Map<string, EditPreview>> {
	const previews = new Map<string, EditPreview>();
	let expired = false, bytes = 0, searched = 0;
	const work = async () => {
		const files = new Map<string, string | undefined>();
		for (const call of content) {
			if (call.type !== "toolCall" || (call.name !== "edit" && call.name !== "write") || typeof call.arguments?.path !== "string") continue;
			const places = await placesOf(call.arguments.path, cwd);
			if (places.length === 0) continue; // Pi rejects this call; the others still count.
			// An edit after a write in the same message is meant for what the write leaves behind.
			if (call.name === "write") files.set(places[0], undefined);
			if (call.name === "write" || content.filter((other) => other.type === "toolCall" && other.id === call.id).length > 1) continue;
			let target: string | undefined, input: EditInput | undefined;
			try {
				input = editInput(definition, call.arguments);
			} catch { /* Pi rejects this one too. */ }
			if (!input) continue;
			for (const place of places) {
				// A file that an earlier write will create counts as well.
				const missing = !files.has(place) && await lstat(place).then(() => false, (error) => error.code === "ENOENT");
				if (expired) return;
				if (missing) continue;
				target = place;
				break;
			}
			if (!target) continue;
			if (!files.has(target)) {
				const text = await readTextSnapshot(target, Math.min(MAX_PREVIEW_BYTES, MAX_MESSAGE_BYTES - bytes), (read) => { bytes += read; });
				if (expired) return;
				files.set(target, text ?? undefined);
			}
			const text = files.get(target);
			const search = (text?.length ?? 0) * input.edits.length;
			if (text === undefined || searched + search > MAX_SEARCHED) continue;
			searched += search;
			const lines = locateEdits(text, changes(input.edits));
			previews.set(call.id, { key: editKey(input), lines });
		}
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([work(), new Promise((done) => { timer = setTimeout(done, MAX_WAIT_MS); })]).catch(() => {});
	clearTimeout(timer);
	expired = true;
	return previews;
}

/** Pi's own edit. The lines found before it ran are saved with the result, and so are the edits if an extension changed them. */
export function recordEdits(definition: ToolDefinition<any, any>, cwd: string, previewOf: (id: string, ctx: any) => EditPreview | undefined): ToolDefinition<any, any> {
	if (definition.parameters !== createEditToolDefinition(cwd).parameters || !definition.prepareArguments) throw new Error("not Pi's edit");
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			let recorded: { preview?: EditPreview["lines"]; executed?: EditInput } | undefined;
			try {
				const key = editKey(params as EditInput);
				const asked = requestedArguments(ctx, id);
				const input = asked && editInput(definition, asked);
				if (asked && (!input || editKey(input) !== key)) {
					const { path, edits } = params as EditInput;
					const texts = edits.flatMap(({ oldText, newText }) => [oldText, newText]).join("\n"), { lines, chars } = savedDiffBudget();
					// Without them the row shows Pi's patch, which is saved anyway.
					const fits = texts.length <= chars && normalizeToLf(texts).split("\n", lines + 1).length <= lines;
					recorded = { executed: { path, edits: fits ? edits.map(({ oldText, newText }) => ({ oldText, newText })) : [] } };
				} else {
					const preview = previewOf(id, ctx);
					// Where the match was rough, the patch says more than these places.
					if (preview?.lines && preview.key === key && preview.lines.every(({ oldText }) => oldText === undefined)) recorded = { preview: preview.lines };
				}
			} catch { /* Pi's result says enough to draw the row. */ }
			const result = await definition.execute(id, params, signal, onUpdate, ctx);
			return recorded ? { ...result, details: { ...result.details, ...recorded } } : result;
		},
	};
}
