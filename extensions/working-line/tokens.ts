import type { MessageUpdateEvent } from "@earendil-works/pi-coding-agent";

type StreamEvent = MessageUpdateEvent["assistantMessageEvent"];

/** Characters the model wrote for one block: text, thinking, or the arguments of a call. */
function blockLength(block: any): number {
	if (block?.type === "text" && typeof block.text === "string") return block.text.length;
	if (block?.type === "thinking" && typeof block.thinking === "string") return block.thinking.length;
	if (block?.type !== "toolCall") return 0;
	try {
		return JSON.stringify(block.arguments ?? {}).length;
	} catch {
		return 0;
	}
}

const estimate = (lengths: number[]): number => Math.round(lengths.reduce((sum, length) => sum + length, 0) / 4);

/** What the provider counted for a finished message, or else an estimate. */
function messageTokens(message: any): number {
	const reported = message?.usage?.output;
	if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) return reported;
	return Array.isArray(message?.content) ? estimate(message.content.map(blockLength)) : 0;
}

/**
 * The output tokens of a request. A message that still streams counts a quarter of its characters, so that the number
 * climbs as the model writes; when it ends, the provider's own number takes the place of that.
 */
export class TokenCounter {
	private finished = 0;
	/** By the place of each block in the message that streams. */
	private streamed: number[] = [];

	get total(): number {
		return this.finished + estimate(this.streamed);
	}

	update(event: StreamEvent): void {
		switch (event.type) {
			case "start":
				return this.dropStream();
			case "text_start":
			case "thinking_start":
			case "toolcall_start":
				this.streamed[event.contentIndex] = 0;
				return;
			case "text_delta":
			case "thinking_delta":
			case "toolcall_delta":
				this.streamed[event.contentIndex] = (this.streamed[event.contentIndex] ?? 0) + (event.delta?.length ?? 0);
				return;
			case "text_end":
			case "thinking_end":
				this.streamed[event.contentIndex] = event.content?.length ?? 0;
				return;
			case "toolcall_end":
				this.streamed[event.contentIndex] = blockLength({ type: "toolCall", arguments: event.toolCall?.arguments });
		}
	}

	finish(message: unknown): void {
		this.finished += messageTokens(message);
		this.dropStream();
	}

	dropStream(): void {
		this.streamed = [];
	}

	reset(): void {
		this.finished = 0;
		this.dropStream();
	}
}

const EASE_MS = 150;

/**
 * The next number to show on the way from `shown` to `target`, never past it. Tokens come in chunks, so the number counts up
 * to each new total instead of jumping there: it closes some 63% of the gap every EASE_MS, and at least one token.
 */
export function easeTokenCount(shown: number, target: number, elapsedMs: number): number {
	const gap = Math.abs(target - shown);
	const step = Math.max(1, Math.round(gap * (1 - Math.exp(-Math.max(0, elapsedMs) / EASE_MS))));
	return step >= gap ? target : shown + Math.sign(target - shown) * step;
}
