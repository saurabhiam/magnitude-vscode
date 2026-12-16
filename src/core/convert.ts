/**
 * Pure conversion between VS Code's language model message shapes and OpenAI
 * chat-completions shapes used by Magnitude.
 *
 * Nothing here imports `vscode` at runtime: parts are recognised structurally
 * so the same code works with revived ext-host class instances and with plain
 * objects in tests.
 */

export type OpenAiContentPart =
	| { type: 'text'; text: string }
	| { type: 'image_url'; image_url: { url: string } };

export interface OpenAiToolCall {
	id: string;
	type: 'function';
	function: {
		name: string;
		arguments: string;
	};
}

export interface OpenAiMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string | OpenAiContentPart[] | null;
	tool_calls?: OpenAiToolCall[];
	tool_call_id?: string;
}

export interface OpenAiTool {
	type: 'function';
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface LmMessageLike {
	readonly role: number;
	readonly content: ReadonlyArray<unknown> | string;
	readonly name?: string | undefined;
}

export interface LmToolLike {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: object | undefined;
}

const ROLE_USER = 1;
const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isDataPart(part: unknown): part is { mimeType: string; data: Uint8Array } {
	if (!isRecord(part)) {
		return false;
	}
	const mimeType = part.mimeType;
	const data = part.data;
	if (typeof mimeType !== 'string') {
		return false;
	}
	if (data instanceof Uint8Array) {
		return true;
	}
	return ArrayBuffer.isView(data) && (data as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT === 1;
}

export function isToolResultPart(part: unknown): part is { callId: string; content: ReadonlyArray<unknown>; isError?: boolean } {
	return isRecord(part)
		&& typeof part.callId === 'string'
		&& Array.isArray(part.content);
}

export function isToolCallPart(part: unknown): part is { callId: string; name: string; input: unknown } {
	return isRecord(part)
		&& typeof part.callId === 'string'
		&& typeof part.name === 'string'
		&& !('content' in part);
}

export function isThinkingPart(part: unknown): boolean {
	if (!isRecord(part)) {
		return false;
	}
	if ('callId' in part || 'mimeType' in part) {
		return false;
	}
	if ('id' in part || 'metadata' in part) {
		return 'value' in part && (typeof part.value === 'string' || Array.isArray(part.value));
	}
	// `LanguageModelThinkingPart` instances can carry an empty id/metadata; the
	// class name survives minification poorly, so treat value+id/metadata as the
	// signal above and fall back to constructor name for odd shapes.
	return typeof part.value === 'string'
		&& typeof (part as { constructor?: { name?: string } }).constructor?.name === 'string'
		&& (part as { constructor: { name: string } }).constructor.name.includes('Thinking');
}

export function isTextPart(part: unknown): part is { value: string } {
	if (!isRecord(part)) {
		return false;
	}
	if (typeof part.value !== 'string') {
		return false;
	}
	if ('callId' in part || 'mimeType' in part || 'id' in part || 'metadata' in part || '$mid' in part) {
		return false;
	}
	// Allow `audience` which VS Code attaches to text parts.
	return Object.keys(part).every(key => key === 'value' || key === 'audience');
}

function isImageMime(mimeType: string): boolean {
	return mimeType.trim().toLowerCase().startsWith('image/');
}

function normalizeMimeType(mimeType: string): string {
	const base = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
	return base;
}

function isTextualDataMime(mimeType: string): boolean {
	const normalized = normalizeMimeType(mimeType);
	return normalized.startsWith('text/')
		|| normalized === 'application/json'
		|| (normalized.startsWith('application/') && normalized.endsWith('+json'));
}

function dataPartToText(part: { data: Uint8Array }): string {
	return Buffer.from(part.data).toString('utf8');
}

function imagePartToDataUrl(part: { mimeType: string; data: Uint8Array }): string {
	const normalized = normalizeMimeType(part.mimeType);
	const mime = normalized.startsWith('image/') ? normalized : 'image/png';
	return `data:${mime};base64,${Buffer.from(part.data).toString('base64')}`;
}

function roleToOpenAi(role: number): 'system' | 'user' | 'assistant' {
	if (role === ROLE_ASSISTANT) {
		return 'assistant';
	}
	if (role === ROLE_SYSTEM) {
		return 'system';
	}
	return 'user';
}

function textFromContent(content: ReadonlyArray<unknown>): string {
	const pieces: string[] = [];
	for (const part of content) {
		if (isTextPart(part)) {
			pieces.push(part.value);
		} else if (isDataPart(part) && isTextualDataMime(part.mimeType)) {
			pieces.push(dataPartToText(part));
		}
	}
	return pieces.join('');
}

function toolResultToParts(part: { content: ReadonlyArray<unknown> }): { text: string; images: string[] } {
	const pieces: string[] = [];
	const images: string[] = [];
	for (const item of part.content) {
		if (typeof item === 'string') {
			pieces.push(item);
		} else if (isTextPart(item)) {
			pieces.push(item.value);
		} else if (isDataPart(item)) {
			if (isImageMime(item.mimeType)) {
				images.push(imagePartToDataUrl(item));
			} else if (isTextualDataMime(item.mimeType)) {
				pieces.push(dataPartToText(item));
			}
		} else if (isRecord(item) && 'value' in item) {
			// Prompt-tsx parts and other structured tool output.
			const value = item.value;
			pieces.push(typeof value === 'string' ? value : safeJson(value));
		} else if (item !== undefined && item !== null) {
			pieces.push(safeJson(item));
		}
	}
	return { text: pieces.join('\n'), images };
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function assistantToolCall(part: { callId: string; name: string; input: unknown }): OpenAiToolCall {
	let args: string;
	try {
		args = JSON.stringify(part.input ?? {});
	} catch {
		args = '{}';
	}
	if (args === undefined) {
		args = '{}';
	}
	return {
		id: part.callId,
		type: 'function',
		function: { name: part.name, arguments: args },
	};
}

function userContentToOpenAi(content: ReadonlyArray<unknown>): string | OpenAiContentPart[] | undefined {
	const parts: OpenAiContentPart[] = [];
	let textBuffer = '';
	let hasImages = false;

	const flushText = () => {
		if (textBuffer.length > 0) {
			parts.push({ type: 'text', text: textBuffer });
			textBuffer = '';
		}
	};

	for (const part of content) {
		if (isToolResultPart(part) || isToolCallPart(part) || isThinkingPart(part)) {
			continue;
		}
		if (typeof part === 'string') {
			textBuffer += part;
			continue;
		}
		if (isDataPart(part)) {
			if (isImageMime(part.mimeType)) {
				flushText();
				hasImages = true;
				parts.push({ type: 'image_url', image_url: { url: imagePartToDataUrl(part) } });
			} else if (isTextualDataMime(part.mimeType)) {
				textBuffer += dataPartToText(part);
			}
			// Other data parts (cache_control, usage, stateful_marker, ...) are internal.
			continue;
		}
		if (isTextPart(part)) {
			textBuffer += part.value;
		}
	}

	if (!hasImages) {
		return textBuffer.length > 0 ? textBuffer : undefined;
	}
	flushText();
	return parts;
}

/**
 * Converts provider messages into OpenAI chat messages.
 *
 * - System roles (including VS Code's runtime-only System = 3) become `system`.
 * - Tool results become separate `tool` messages; images returned by tools are
 *   forwarded in a follow-up user message because OpenAI tool messages are
 *   text-only.
 * - Thinking parts and internal data parts are dropped.
 */
export function convertMessages(messages: readonly LmMessageLike[]): OpenAiMessage[] {
	const out: OpenAiMessage[] = [];

	for (const message of messages) {
		const role = roleToOpenAi(message.role);
		const content: ReadonlyArray<unknown> = typeof message.content === 'string'
			? [message.content]
			: (Array.isArray(message.content) ? message.content : []);

		if (role === 'system') {
			const text = textFromContent(content);
			if (text.length > 0) {
				out.push({ role: 'system', content: text });
			}
			continue;
		}

		if (role === 'assistant') {
			let text = '';
			const toolCalls: OpenAiToolCall[] = [];
			for (const part of content) {
				if (typeof part === 'string') {
					text += part;
				} else if (isToolCallPart(part)) {
					toolCalls.push(assistantToolCall(part));
				} else if (isTextPart(part)) {
					text += part.value;
				}
			}
			if (toolCalls.length > 0) {
				out.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: toolCalls });
			} else if (text.length > 0) {
				out.push({ role: 'assistant', content: text });
			}
			continue;
		}

		// User message: tool results first so they directly follow the assistant tool call.
		const toolMessages: OpenAiMessage[] = [];
		for (const part of content) {
			if (isToolResultPart(part)) {
				const result = toolResultToParts(part);
				toolMessages.push({ role: 'tool', tool_call_id: part.callId, content: result.text });
				if (result.images.length > 0) {
					toolMessages.push({
						role: 'user',
						content: [
							{ type: 'text', text: 'Images returned by the tool call above:' },
							...result.images.map(url => ({ type: 'image_url' as const, image_url: { url } })),
						],
					});
				}
			}
		}
		out.push(...toolMessages);

		const userContent = userContentToOpenAi(content);
		if (userContent !== undefined) {
			out.push({ role: 'user', content: userContent });
		}
	}

	return out;
}

function sanitizeToolSchema(schema: unknown): Record<string, unknown> {
	if (!isRecord(schema) || Object.keys(schema).length === 0) {
		return { type: 'object', properties: {} };
	}
	const out: Record<string, unknown> = { ...schema };
	if (typeof out.type !== 'string') {
		out.type = 'object';
	}
	if (out.type === 'object' && !isRecord(out.properties)) {
		out.properties = {};
	}
	return out;
}

export function convertTools(tools: readonly LmToolLike[] | undefined): OpenAiTool[] | undefined {
	if (!tools || tools.length === 0) {
		return undefined;
	}
	const out: OpenAiTool[] = [];
	for (const tool of tools) {
		if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) {
			continue;
		}
		out.push({
			type: 'function',
			function: {
				name: tool.name,
				description: typeof tool.description === 'string' ? tool.description : '',
				parameters: sanitizeToolSchema(tool.inputSchema),
			},
		});
	}
	return out.length > 0 ? out : undefined;
}

/**
 * Flattens a message (or string) to the plain text used for token counting.
 * Tool calls/results are included as JSON so their tokens are budgeted too.
 */
export function flattenForTokenCount(input: string | { readonly role?: number; readonly content?: unknown }): string {
	if (typeof input === 'string') {
		return input;
	}
	const content = input?.content;
	if (typeof content === 'string') {
		return content;
	}
	if (!Array.isArray(content)) {
		return '';
	}
	const pieces: string[] = [];
	for (const part of content) {
		if (typeof part === 'string') {
			pieces.push(part);
		} else if (isThinkingPart(part)) {
			// Reasoning from previous turns is not replayed to the model.
			continue;
		} else if (isTextPart(part)) {
			pieces.push(part.value);
		} else if (isDataPart(part)) {
			if (isTextualDataMime(part.mimeType)) {
				pieces.push(dataPartToText(part));
			}
		} else if (isToolCallPart(part)) {
			pieces.push(part.name);
			pieces.push(safeJson(part.input));
		} else if (isToolResultPart(part)) {
			const result = toolResultToParts(part);
			pieces.push(result.text);
		} else if (isRecord(part) && 'value' in part && typeof part.value === 'string') {
			pieces.push(part.value);
		} else if (part !== undefined && part !== null) {
			pieces.push(safeJson(part));
		}
	}
	return pieces.join('\n');
}

/** Number of image content parts in a message, for image token estimates. */
export function countImagesInMessage(input: string | { readonly content?: unknown }): number {
	if (typeof input === 'string' || !Array.isArray(input?.content)) {
		return 0;
	}
	let count = 0;
	for (const part of input.content) {
		if (isDataPart(part) && isImageMime(part.mimeType)) {
			count++;
		} else if (isToolResultPart(part)) {
			for (const item of part.content) {
				if (isDataPart(item) && isImageMime(item.mimeType)) {
					count++;
				}
			}
		}
	}
	return count;
}
