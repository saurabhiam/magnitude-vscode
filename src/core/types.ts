/** Wire types for Magnitude's OpenAI-compatible and Anthropic-compatible API. */

export interface MagnitudeReasoning {
	supported_efforts?: string[];
	default_effort?: string;
	default_enabled?: boolean;
	mandatory?: boolean;
}

export interface MagnitudeArchitecture {
	input_modalities?: string[];
	output_modalities?: string[];
}

export interface MagnitudeModel {
	id: string;
	object?: string;
	created?: number;
	owned_by?: string;
	name?: string;
	description?: string;
	context_length?: number;
	architecture?: MagnitudeArchitecture;
	supported_parameters?: string[];
	reasoning?: MagnitudeReasoning;
	top_provider?: {
		context_length?: number;
		max_completion_tokens?: number;
	};
}

export interface MagnitudeModelsResponse {
	object?: string;
	data?: MagnitudeModel[];
}

export interface MagnitudeHealth {
	service?: string;
	version?: string;
	revision?: number | string;
	state?: unknown;
}

export interface MagnitudeUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: {
		cached_tokens?: number;
	};
	[key: string]: unknown;
}

export interface MagnitudeToolCallFunctionDelta {
	name?: string;
	arguments?: string;
}

export interface MagnitudeToolCallDelta {
	index?: number;
	id?: string;
	type?: string;
	function?: MagnitudeToolCallFunctionDelta;
}

export type MagnitudeTextPart = string | { type?: string; text?: string };

export interface MagnitudeDelta {
	role?: string;
	content?: MagnitudeTextPart | ReadonlyArray<MagnitudeTextPart> | null;
	reasoning_content?: MagnitudeTextPart | ReadonlyArray<MagnitudeTextPart> | null;
	reasoning?: MagnitudeTextPart | ReadonlyArray<MagnitudeTextPart> | null;
	tool_calls?: MagnitudeToolCallDelta[];
}

export interface MagnitudeMessage extends MagnitudeDelta {
	refusal?: string | null;
}

export interface MagnitudeChoice {
	index?: number;
	delta?: MagnitudeDelta;
	message?: MagnitudeMessage;
	finish_reason?: string | null;
}

export interface MagnitudeErrorBody {
	error?: string | { message?: string; type?: string; code?: string } | null;
	message?: string;
	detail?: string;
}

export interface MagnitudeStreamChunk extends MagnitudeErrorBody {
	id?: string;
	object?: string;
	model?: string;
	choices?: MagnitudeChoice[];
	usage?: MagnitudeUsage | null;
}
