/**
 * Incremental processing of OpenAI-compatible chat-completion chunks into
 * provider-level events. Pure TypeScript with no VS Code dependency so it can
 * be unit tested directly.
 */

import type { MagnitudeChoice, MagnitudeDelta, MagnitudeStreamChunk, MagnitudeUsage } from './types';

export interface NormalizedUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly totalTokens: number;
	readonly cachedTokens?: number;
}

export type StreamEvent =
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'reasoning'; readonly text: string }
	| { readonly type: 'toolCall'; readonly callId: string; readonly name: string; readonly input: Record<string, unknown> }
	| { readonly type: 'usage'; readonly usage: NormalizedUsage }
	| { readonly type: 'finish'; readonly reason: string | undefined };

interface PendingToolCall {
	id: string;
	name: string;
	arguments: string;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function textOf(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}
	if (Array.isArray(value)) {
		let out = '';
		for (const item of value) {
			if (typeof item === 'string') {
				out += item;
			} else if (item && typeof item === 'object') {
				const record = item as Record<string, unknown>;
				if ((record.type === 'text' || record.type === undefined) && typeof record.text === 'string') {
					out += record.text;
				}
			}
		}
		return out;
	}
	return '';
}

export function normalizeUsage(usage: MagnitudeUsage | null | undefined): NormalizedUsage | undefined {
	if (!usage || typeof usage !== 'object') {
		return undefined;
	}
	const prompt = isFiniteNumber(usage.prompt_tokens) ? usage.prompt_tokens : undefined;
	const completion = isFiniteNumber(usage.completion_tokens) ? usage.completion_tokens : undefined;
	const reportedTotal = isFiniteNumber(usage.total_tokens) ? usage.total_tokens : undefined;
	if (prompt === undefined && completion === undefined && reportedTotal === undefined) {
		return undefined;
	}
	const promptTokens = prompt ?? 0;
	const completionTokens = completion ?? 0;
	const totalTokens = reportedTotal ?? promptTokens + completionTokens;
	const cached = usage.prompt_tokens_details && isFiniteNumber(usage.prompt_tokens_details.cached_tokens)
		? usage.prompt_tokens_details.cached_tokens
		: undefined;
	return cached === undefined
		? { promptTokens, completionTokens, totalTokens }
		: { promptTokens, completionTokens, totalTokens, cachedTokens: cached };
}

export function parseToolArguments(raw: string): Record<string, unknown> {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return {};
	}
	if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
		return parsed as Record<string, unknown>;
	}
	return {};
}

export interface ChatStreamProcessorOptions {
	/** Prefix for generated call IDs when the server does not supply one. */
	readonly syntheticIdPrefix?: string;
}

/**
 * Accumulates streamed deltas (text, reasoning, tool calls, usage) and turns
 * them into ordered events. Tool calls are emitted once, when complete.
 */
export class ChatStreamProcessor {
	private readonly pending = new Map<number, PendingToolCall>();
	private readonly syntheticIdPrefix: string;
	private nextSyntheticId = 0;
	private lastToolIndex = -1;
	private toolCallsFlushed = false;
	private finishReason: string | undefined;
	private finishEmitted = false;

	constructor(options?: ChatStreamProcessorOptions) {
		this.syntheticIdPrefix = options?.syntheticIdPrefix ?? 'magnitude_call';
	}

	process(chunk: MagnitudeStreamChunk): StreamEvent[] {
		const events: StreamEvent[] = [];
		if (!chunk || typeof chunk !== 'object') {
			return events;
		}

		const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
		for (const choice of choices) {
			this.processChoice(choice, events);
		}

		const usage = normalizeUsage(chunk.usage);
		if (usage) {
			events.push({ type: 'usage', usage });
		}
		return events;
	}

	/** Flushes any remaining tool calls and the finish marker at end of stream. */
	finish(): StreamEvent[] {
		const events: StreamEvent[] = [];
		this.flushToolCalls(events);
		if (!this.finishEmitted) {
			this.finishEmitted = true;
			events.push({ type: 'finish', reason: this.finishReason });
		}
		return events;
	}

	get hasPendingToolCalls(): boolean {
		return this.pending.size > 0;
	}

	private processChoice(choice: MagnitudeChoice | undefined, events: StreamEvent[]): void {
		if (!choice || typeof choice !== 'object') {
			return;
		}

		// Streaming responses carry `delta`; non-streaming fallbacks carry `message`.
		const delta: MagnitudeDelta | undefined = choice.delta
			?? (choice.message ? { ...choice.message, tool_calls: choice.message.tool_calls } : undefined);
		if (delta) {
			this.processDelta(delta, events);
		}

		if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
			if (this.finishReason === undefined) {
				this.finishReason = choice.finish_reason;
			}
			this.flushToolCalls(events);
			if (!this.finishEmitted) {
				this.finishEmitted = true;
				events.push({ type: 'finish', reason: this.finishReason });
			}
		}
	}

	private processDelta(delta: MagnitudeDelta, events: StreamEvent[]): void {
		const reasoning = textOf(delta.reasoning_content) || textOf(delta.reasoning);
		if (reasoning.length > 0) {
			events.push({ type: 'reasoning', text: reasoning });
		}

		const content = textOf(delta.content);
		if (content.length > 0) {
			events.push({ type: 'text', text: content });
		}

		if (Array.isArray(delta.tool_calls)) {
			for (const toolDelta of delta.tool_calls) {
				this.processToolCallDelta(toolDelta);
			}
		}
	}

	private processToolCallDelta(toolDelta: unknown): void {
		if (!toolDelta || typeof toolDelta !== 'object') {
			return;
		}
		const delta = toolDelta as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
		const id = typeof delta.id === 'string' && delta.id.length > 0 ? delta.id : undefined;
		const fn = delta.function && typeof delta.function === 'object' ? delta.function : undefined;
		const name = typeof fn?.name === 'string' ? fn.name : undefined;
		const rawArguments = fn?.arguments;
		let argumentsPiece = '';
		if (typeof rawArguments === 'string') {
			argumentsPiece = rawArguments;
		} else if (rawArguments !== undefined && rawArguments !== null) {
			try {
				argumentsPiece = JSON.stringify(rawArguments);
			} catch {
				argumentsPiece = '';
			}
		}

		let index: number;
		if (typeof delta.index === 'number' && Number.isInteger(delta.index) && delta.index >= 0) {
			index = delta.index;
		} else {
			index = this.resolveIndexWithoutHint(id);
		}

		let pending = this.pending.get(index);
		// A different call ID at an occupied index means the server started a new
		// call without an index (notably the non-streaming fallback path).
		if (pending && id && pending.id !== id && pending.id.length > 0 && !pending.id.startsWith(this.syntheticIdPrefix)) {
			index = this.nextFreeIndex();
			pending = undefined;
		}

		if (!pending) {
			pending = {
				id: id ?? `${this.syntheticIdPrefix}_${++this.nextSyntheticId}`,
				name: '',
				arguments: '',
			};
			this.pending.set(index, pending);
		} else if (id && (!pending.id || pending.id.startsWith(this.syntheticIdPrefix))) {
			pending.id = id;
		}

		if (name && name.length > 0) {
			if (pending.name.length === 0) {
				pending.name = name;
			} else if (pending.name !== name && !pending.name.endsWith(name)) {
				pending.name += name;
			}
		}
		if (argumentsPiece.length > 0) {
			pending.arguments += argumentsPiece;
		}
		if (index > this.lastToolIndex) {
			this.lastToolIndex = index;
		}
	}

	private resolveIndexWithoutHint(id: string | undefined): number {
		if (id) {
			for (const [index, pending] of this.pending) {
				if (pending.id === id) {
					return index;
				}
			}
			if (this.lastToolIndex >= 0) {
				const last = this.pending.get(this.lastToolIndex);
				if (last && (last.id.startsWith(this.syntheticIdPrefix) || last.id === id)) {
					return this.lastToolIndex;
				}
			}
			return this.nextFreeIndex();
		}
		if (this.lastToolIndex >= 0) {
			return this.lastToolIndex;
		}
		return 0;
	}

	private nextFreeIndex(): number {
		let index = 0;
		while (this.pending.has(index)) {
			index++;
		}
		return index;
	}

	private flushToolCalls(events: StreamEvent[]): void {
		if (this.toolCallsFlushed) {
			return;
		}
		this.toolCallsFlushed = true;
		const entries = [...this.pending.entries()].sort((a, b) => a[0] - b[0]);
		this.pending.clear();
		for (const [, pending] of entries) {
			if (pending.name.length === 0) {
				continue;
			}
			events.push({
				type: 'toolCall',
				callId: pending.id,
				name: pending.name,
				input: parseToolArguments(pending.arguments),
			});
		}
	}
}
