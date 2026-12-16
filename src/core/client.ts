/**
 * HTTP client for a Magnitude server (default http://127.0.0.1:10100).
 *
 * Chat uses the OpenAI-compatible endpoint `/inference/v1/chat/completions`
 * with SSE streaming; token counting uses the Anthropic-compatible endpoint
 * `/inference/anthropic/v1/messages/count_tokens`.
 */

import {
	MagnitudeConnectionError,
	MagnitudeHttpError,
	MagnitudeTimeoutError,
	RequestAbortedError,
	RequestTimeoutError,
	isAbortLike,
} from './errors';
import { httpRequest, readBody, type HttpResponse } from './http';
import { SSE_DONE, SseParser } from './sse';
import { ChatStreamProcessor, normalizeUsage, type NormalizedUsage, type StreamEvent } from './stream';
import type {
	MagnitudeErrorBody,
	MagnitudeHealth,
	MagnitudeModel,
	MagnitudeModelsResponse,
	MagnitudeStreamChunk,
} from './types';
import type { OpenAiMessage, OpenAiTool } from './convert';

export interface ClientLogger {
	info(message: string): void;
	warn(message: string): void;
	debug?(message: string): void;
}

export interface ClientConfig {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly headers: Readonly<Record<string, string>>;
}

export interface ChatCompletionRequest {
	readonly model: string;
	readonly messages: readonly OpenAiMessage[];
	readonly tools?: readonly OpenAiTool[];
	readonly tool_choice?: 'auto' | 'required';
	readonly reasoning_effort?: string;
	readonly max_tokens?: number;
}

export interface StreamChatOptions {
	readonly signal?: AbortSignal;
	/** Time to wait for response headers. Omitted or <= 0 means no timeout. */
	readonly timeoutMs?: number;
}

export interface RequestOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

export interface CountTokensMessage {
	readonly role: 'user' | 'assistant';
	readonly content: string;
}

const MAX_ERROR_BODY_CHARS = 4_096;
const DEFAULT_LIST_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
const DEFAULT_COUNT_TOKENS_TIMEOUT_MS = 2_000;

function hasHeader(headers: Record<string, string>, name: string): boolean {
	const lower = name.toLowerCase();
	return Object.keys(headers).some(key => key.toLowerCase() === lower);
}

function errorText(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

function truncate(text: string, max = 300): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > max ? `${collapsed.slice(0, max)}...` : collapsed;
}

function asString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** Extracts a human-readable error message from an error body or SSE chunk. */
export function extractErrorMessage(body: MagnitudeErrorBody & Record<string, unknown>): string | undefined {
	const error = body.error;
	if (typeof error === 'string') {
		return asString(error);
	}
	if (error && typeof error === 'object') {
		const record = error as Record<string, unknown>;
		const message = asString(record.message) ?? asString(record.detail) ?? asString(record.code);
		if (message) {
			return message;
		}
	}
	return asString(body.message) ?? asString(body.detail);
}

export function describeHttpError(status: number, rawBody: string): string {
	let detail: string | undefined;
	const trimmed = rawBody.trim();
	if (trimmed.length > 0) {
		try {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			if (parsed && typeof parsed === 'object') {
				detail = extractErrorMessage(parsed as MagnitudeErrorBody & Record<string, unknown>);
			}
		} catch {
			// Not JSON; fall through to the raw body.
		}
		if (!detail) {
			detail = truncate(trimmed);
		}
	}
	return `Magnitude returned HTTP ${status}${detail ? `: ${truncate(detail, 600)}` : '.'}`;
}

export class MagnitudeClient {
	constructor(
		private readonly config: ClientConfig,
		private readonly logger?: ClientLogger,
	) {}

	private buildHeaders(extra: Record<string, string>, kind: 'openai' | 'anthropic'): Record<string, string> {
		const headers: Record<string, string> = {
			Accept: 'application/json',
			...this.config.headers,
			...extra,
		};
		if (this.config.apiKey.length > 0) {
			if (kind === 'anthropic') {
				if (!hasHeader(headers, 'x-api-key') && !hasHeader(headers, 'authorization')) {
					headers['x-api-key'] = this.config.apiKey;
				}
			} else if (!hasHeader(headers, 'authorization')) {
				headers['Authorization'] = `Bearer ${this.config.apiKey}`;
			}
		}
		return headers;
	}

	private async open(
		method: 'GET' | 'POST',
		path: string,
		body: string | undefined,
		options: {
			timeoutMs?: number;
			signal?: AbortSignal;
			headers?: Record<string, string>;
			kind?: 'openai' | 'anthropic';
		},
	): Promise<HttpResponse> {
		const headers = this.buildHeaders(options.headers ?? {}, options.kind ?? 'openai');
		try {
			const response = await httpRequest({
				url: `${this.config.baseUrl}${path}`,
				method,
				headers,
				body,
				timeoutMs: options.timeoutMs,
				signal: options.signal,
			});
			response.stream.on('error', () => {
				// Prevent late transport errors from becoming uncaught exceptions
				// after the consumer has finished. Active readers still observe
				// the error through the async iterator.
			});
			return response;
		} catch (error) {
			throw this.mapTransportError(error);
		}
	}

	private mapTransportError(error: unknown): Error {
		if (isAbortLike(error)) {
			return error instanceof Error ? error : new RequestAbortedError();
		}
		if (error instanceof RequestTimeoutError) {
			return new MagnitudeTimeoutError(
				this.config.baseUrl,
				error.timeoutMs,
				`No response from Magnitude at ${this.config.baseUrl} within ${Math.max(1, Math.round(error.timeoutMs / 1000))}s.`,
			);
		}
		if (error instanceof Error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code) {
				return new MagnitudeConnectionError(
					this.config.baseUrl,
					code,
					`Cannot reach Magnitude at ${this.config.baseUrl} (${code}): ${error.message}`,
					{ cause: error },
				);
			}
			return error;
		}
		return new Error(String(error));
	}

	private async ensureOk(response: HttpResponse, body: string): Promise<void> {
		if (response.status >= 200 && response.status < 300) {
			return;
		}
		throw new MagnitudeHttpError(response.status, body, describeHttpError(response.status, body));
	}

	private async readErrorBody(response: HttpResponse): Promise<string> {
		try {
			return await readBody(response.stream, 256 * 1024);
		} catch {
			return '';
		} finally {
			response.destroy();
		}
	}

	async listModels(options?: RequestOptions): Promise<MagnitudeModel[]> {
		const response = await this.open('GET', '/inference/v1/models', undefined, {
			timeoutMs: options?.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS,
			signal: options?.signal,
		});
		if (response.status < 200 || response.status >= 300) {
			const body = await this.readErrorBody(response);
			throw new MagnitudeHttpError(response.status, body, describeHttpError(response.status, body));
		}

		let body: string;
		try {
			body = await readBody(response.stream);
		} catch (error) {
			response.destroy();
			throw this.mapTransportError(error);
		}

		let parsed: MagnitudeModelsResponse;
		try {
			parsed = JSON.parse(body) as MagnitudeModelsResponse;
		} catch {
			throw new Error(`Magnitude returned an invalid model list from ${this.config.baseUrl}/inference/v1/models: ${truncate(body, 200)}`);
		}
		if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) {
			throw new Error(`Magnitude returned an unexpected model list from ${this.config.baseUrl}/inference/v1/models.`);
		}
		return parsed.data.filter((model): model is MagnitudeModel =>
			!!model && typeof model === 'object' && typeof model.id === 'string' && model.id.trim().length > 0
		);
	}

	async getHealth(options?: RequestOptions): Promise<MagnitudeHealth> {
		const response = await this.open('GET', '/health', undefined, {
			timeoutMs: options?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
			signal: options?.signal,
		});
		if (response.status < 200 || response.status >= 300) {
			const body = await this.readErrorBody(response);
			throw new MagnitudeHttpError(response.status, body, describeHttpError(response.status, body));
		}
		let body: string;
		try {
			body = await readBody(response.stream);
		} catch (error) {
			response.destroy();
			throw this.mapTransportError(error);
		}
		try {
			const parsed = JSON.parse(body) as MagnitudeHealth;
			return parsed && typeof parsed === 'object' ? parsed : {};
		} catch {
			throw new Error(`Magnitude returned an invalid health response from ${this.config.baseUrl}/health.`);
		}
	}

	/**
	 * Counts tokens using Magnitude's Anthropic-compatible endpoint. Returns
	 * undefined on any failure so callers can fall back to local estimation.
	 */
	async countTokens(
		modelId: string,
		messages: readonly CountTokensMessage[],
		options?: RequestOptions,
	): Promise<number | undefined> {
		if (messages.length === 0) {
			return 0;
		}
		const payload = { model: modelId, messages };
		let response: HttpResponse;
		try {
			response = await this.open('POST', '/inference/anthropic/v1/messages/count_tokens', JSON.stringify(payload), {
				timeoutMs: options?.timeoutMs ?? DEFAULT_COUNT_TOKENS_TIMEOUT_MS,
				signal: options?.signal,
				kind: 'anthropic',
				headers: {
					'Content-Type': 'application/json',
					'anthropic-version': '2023-06-01',
				},
			});
		} catch (error) {
			this.logger?.debug?.(`count_tokens request failed: ${errorText(error)}`);
			return undefined;
		}

		if (response.status < 200 || response.status >= 300) {
			const body = await this.readErrorBody(response);
			this.logger?.debug?.(`count_tokens returned HTTP ${response.status}: ${truncate(body, 200)}`);
			return undefined;
		}

		let body: string;
		try {
			body = await readBody(response.stream);
		} catch (error) {
			response.destroy();
			this.logger?.debug?.(`count_tokens response failed: ${errorText(error)}`);
			return undefined;
		}
		try {
			const parsed = JSON.parse(body) as { input_tokens?: unknown };
			return typeof parsed.input_tokens === 'number' && Number.isFinite(parsed.input_tokens) && parsed.input_tokens >= 0
				? parsed.input_tokens
				: undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Streams a chat completion. Every text, reasoning, tool-call, usage and
	 * finish event is delivered to `onEvent` as soon as it is parsed.
	 */
	async streamChatCompletion(
		request: ChatCompletionRequest,
		onEvent: (event: StreamEvent) => void,
		options?: StreamChatOptions,
	): Promise<void> {
		const body = JSON.stringify({
			...request,
			stream: true,
			stream_options: { include_usage: true },
		});
		const response = await this.open('POST', '/inference/v1/chat/completions', body, {
			timeoutMs: options?.timeoutMs,
			signal: options?.signal,
			headers: {
				'Content-Type': 'application/json',
				Accept: 'text/event-stream',
			},
		});

		if (response.status < 200 || response.status >= 300) {
			const errorBody = await this.readErrorBody(response);
			throw new MagnitudeHttpError(response.status, errorBody, describeHttpError(response.status, errorBody));
		}

		const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
		const processor = new ChatStreamProcessor();
		let sawSubstantive = false;
		const deliver = (events: StreamEvent[]): void => {
			for (const event of events) {
				if (event.type !== 'finish' || event.reason !== undefined) {
					sawSubstantive = true;
				}
				onEvent(event);
			}
		};

		const handlePayloads = (payloads: string[]): boolean => {
			for (const payload of payloads) {
				if (payload.trim() === SSE_DONE) {
					return true;
				}
				let chunk: MagnitudeStreamChunk;
				try {
					chunk = JSON.parse(payload) as MagnitudeStreamChunk;
				} catch {
					throw new Error(`Magnitude sent an invalid stream chunk: ${truncate(payload, 200)}`);
				}
				const errorMessage = extractErrorMessage(chunk as MagnitudeErrorBody & Record<string, unknown>);
				if (errorMessage) {
					throw new Error(`Magnitude stream error: ${errorMessage}`);
				}
				deliver(processor.process(chunk));
			}
			return false;
		};

		if (contentType.includes('text/event-stream')) {
			let sawDone = false;
			const parser = new SseParser();
			try {
				response.stream.setEncoding('utf8');
				for await (const raw of response.stream) {
					if (options?.signal?.aborted) {
						throw new RequestAbortedError();
					}
					const text = typeof raw === 'string' ? raw : raw.toString('utf8');
					if (handlePayloads(parser.push(text))) {
						sawDone = true;
						break;
					}
				}
				if (!sawDone) {
					handlePayloads(parser.finish());
				}
			} catch (error) {
				if (error instanceof MagnitudeHttpError || isAbortLike(error) || error instanceof RequestAbortedError) {
					throw error;
				}
				if (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string') {
					throw this.mapTransportError(error);
				}
				throw error;
			} finally {
				response.destroy();
			}
		} else {
			// Non-SSE response: either a JSON completion (from a proxy or legacy
			// server) or an SSE stream mislabeled with another content type.
			let raw: string;
			try {
				raw = await readBody(response.stream);
			} catch (error) {
				response.destroy();
				throw this.mapTransportError(error);
			} finally {
				response.destroy();
			}
			const trimmed = raw.trim();
			if (trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':')) {
				const parser = new SseParser();
				handlePayloads(parser.push(raw));
				handlePayloads(parser.finish());
			} else {
				let parsed: MagnitudeStreamChunk;
				try {
					parsed = JSON.parse(trimmed) as MagnitudeStreamChunk;
				} catch {
					throw new Error(`Magnitude returned an unexpected response: ${truncate(raw, 200)}`);
				}
				const errorMessage = extractErrorMessage(parsed as MagnitudeErrorBody & Record<string, unknown>);
				if (errorMessage) {
					throw new Error(`Magnitude error: ${errorMessage}`);
				}
				if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) {
					throw new Error(`Magnitude returned an unexpected response: ${truncate(raw, 200)}`);
				}
				deliver(processor.process(parsed));
			}
		}

		deliver(processor.finish());
		if (!sawSubstantive) {
			throw new Error('Magnitude closed the stream without returning any content.');
		}
	}
}

export function summarizeUsage(usage: NormalizedUsage | undefined): string {
	if (!usage) {
		return 'no usage reported';
	}
	const cached = usage.cachedTokens !== undefined ? `, ${usage.cachedTokens} cached` : '';
	return `${usage.promptTokens} prompt${cached}, ${usage.completionTokens} completion, ${usage.totalTokens} total`;
}

export { normalizeUsage };
