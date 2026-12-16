/**
 * Maps Magnitude model metadata to VS Code language-model metadata and handles
 * reasoning-effort levels.
 */

import type { MagnitudeModel, MagnitudeReasoning } from './types';

export interface ReasoningDescriptor {
	readonly efforts: readonly string[];
	/** Default effort resolved from Magnitude's `default_enabled`/`default_effort`. */
	readonly defaultEffort: string | undefined;
	readonly mandatory: boolean;
}

export interface ModelDescriptor {
	readonly id: string;
	readonly name: string;
	readonly family: string;
	readonly description: string | undefined;
	readonly ownedBy: string | undefined;
	readonly sourceLabel: string;
	readonly contextWindow: number;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	readonly supportsTools: boolean;
	readonly supportsImages: boolean;
	readonly supportsReasoningEffortParam: boolean;
	readonly reasoning: ReasoningDescriptor | undefined;
}

export const DEFAULT_CONTEXT_WINDOW = 32_768;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

export interface ReasoningSchemaProperty {
	type: 'string';
	title: string;
	enum: string[];
	enumItemLabels: string[];
	enumDescriptions: string[];
	default?: string;
	group: string;
}

export interface ModelConfigurationSchema {
	properties: Record<string, unknown>;
}

/** Extra metadata VS Code reads from provider-supplied model info. */
export interface VscodeModelInformation {
	id: string;
	name: string;
	family: string;
	version: string;
	maxInputTokens: number;
	maxOutputTokens: number;
	tooltip: string;
	detail?: string;
	capabilities: {
		imageInput: boolean;
		toolCalling: boolean;
	};
	// Fields read by VS Code from the model info object even though they are not
	// part of the 1.104 type surface. Older versions simply ignore them.
	maxContextWindowTokens: number;
	isBYOK: boolean;
	isUserSelectable: boolean;
	configurationSchema?: ModelConfigurationSchema;
	// Internal data the provider attaches and receives back during chat.
	magnitudeContext?: unknown;
}

export function reasoningEffortLabel(level: string): string {
	switch (level) {
		case 'none': return 'None';
		case 'minimal': return 'Minimal';
		case 'low': return 'Low';
		case 'medium': return 'Medium';
		case 'high': return 'High';
		case 'xhigh': return 'Extra High';
		case 'max': return 'Max';
		default: return level.length > 0 ? level.charAt(0).toUpperCase() + level.slice(1) : level;
	}
}

export function reasoningEffortDescription(level: string): string {
	switch (level) {
		case 'none': return 'No reasoning applied';
		case 'minimal': return 'Minimal reasoning for fastest responses';
		case 'low': return 'Faster responses with less reasoning';
		case 'medium': return 'Balanced reasoning and speed';
		case 'high': return 'Greater reasoning depth but slower';
		case 'xhigh': return 'Highest reasoning depth but slowest';
		case 'max': return 'Absolute maximum capability with no constraints';
		default: return level;
	}
}

export function formatTokenCount(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) {
		return '0';
	}
	if (tokens >= 1_048_576) {
		const value = tokens / 1_048_576;
		const rounded = Math.round(value * 10) / 10;
		return `${rounded}M`;
	}
	if (tokens >= 1024) {
		return `${Math.round(tokens / 1024)}K`;
	}
	return String(tokens);
}

function sourceLabel(ownedBy: string | undefined): string {
	const normalized = (ownedBy ?? '').trim().toLowerCase();
	switch (normalized) {
		case '': return 'Magnitude';
		case 'magnitude': return 'Magnitude';
		case 'ollama': return 'Ollama';
		case 'huggingface-cache':
		case 'huggingface': return 'Hugging Face';
		default: return ownedBy ?? 'Magnitude';
	}
}

function slugify(value: string): string {
	const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	return slug;
}

function deriveReasoning(reasoning: MagnitudeReasoning | undefined): ReasoningDescriptor | undefined {
	if (!reasoning || typeof reasoning !== 'object') {
		return undefined;
	}
	const mandatory = reasoning.mandatory === true;
	const seen = new Set<string>();
	let efforts: string[] = [];
	if (Array.isArray(reasoning.supported_efforts)) {
		for (const effort of reasoning.supported_efforts) {
			if (typeof effort !== 'string') {
				continue;
			}
			const trimmed = effort.trim();
			if (trimmed.length === 0 || seen.has(trimmed)) {
				continue;
			}
			seen.add(trimmed);
			efforts.push(trimmed);
		}
	}
	if (mandatory) {
		efforts = efforts.filter(effort => effort !== 'none');
	}
	if (efforts.length === 0) {
		return undefined;
	}

	let defaultEffort: string | undefined;
	if (reasoning.default_enabled === false) {
		defaultEffort = efforts.includes('none') ? 'none' : undefined;
	} else if (typeof reasoning.default_effort === 'string' && efforts.includes(reasoning.default_effort)) {
		defaultEffort = reasoning.default_effort;
	}
	if (defaultEffort === undefined && reasoning.default_enabled !== false) {
		defaultEffort = efforts.includes('medium') ? 'medium' : efforts[0];
	}
	return { efforts, defaultEffort, mandatory };
}

export function descriptorFromMagnitude(model: MagnitudeModel): ModelDescriptor {
	const rawContext = positiveNumber(model.context_length)
		?? positiveNumber(model.top_provider?.context_length)
		?? DEFAULT_CONTEXT_WINDOW;
	const rawOutput = positiveNumber(model.top_provider?.max_completion_tokens)
		?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, rawContext);
	const contextWindow = Math.max(1, Math.floor(rawContext));
	const maxOutputTokens = Math.max(1, Math.min(Math.floor(rawOutput), contextWindow));
	const maxInputTokens = Math.max(1, contextWindow - maxOutputTokens);

	const supportedParameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : undefined;
	const supportsTools = supportedParameters ? supportedParameters.includes('tools') : true;
	const inputModalities = Array.isArray(model.architecture?.input_modalities)
		? model.architecture.input_modalities
		: [];
	const supportsImages = inputModalities.some(modality => typeof modality === 'string' && modality.toLowerCase() === 'image');
	const supportsReasoningEffortParam = supportedParameters
		? (supportedParameters.includes('reasoning_effort') || supportedParameters.includes('reasoning'))
		: false;

	const name = typeof model.name === 'string' && model.name.trim().length > 0 ? model.name.trim() : model.id;
	const description = typeof model.description === 'string' && model.description.trim().length > 0
		? model.description.trim()
		: undefined;

	return {
		id: model.id,
		name,
		family: slugify(name) || model.id,
		description,
		ownedBy: model.owned_by,
		sourceLabel: sourceLabel(model.owned_by),
		contextWindow,
		maxInputTokens,
		maxOutputTokens,
		supportsTools,
		supportsImages,
		supportsReasoningEffortParam,
		reasoning: deriveReasoning(model.reasoning),
	};
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function buildReasoningEffortSchemaProperty(
	efforts: readonly string[],
	defaultEffort: string | undefined
): ReasoningSchemaProperty {
	const property: ReasoningSchemaProperty = {
		type: 'string',
		title: 'Effort Level',
		enum: [...efforts],
		enumItemLabels: efforts.map(reasoningEffortLabel),
		enumDescriptions: efforts.map(reasoningEffortDescription),
		group: 'navigation',
	};
	if (defaultEffort !== undefined && efforts.includes(defaultEffort)) {
		property.default = defaultEffort;
	}
	return property;
}

/** Fallback descriptor when a chat request arrives without cached metadata. */
export function descriptorFromVscodeInfo(model: {
	readonly id: string;
	readonly name?: string;
	readonly family?: string;
	readonly maxInputTokens?: number;
	readonly maxOutputTokens?: number;
	readonly capabilities?: { readonly imageInput?: boolean; readonly toolCalling?: boolean | number };
}): ModelDescriptor {
	const maxInput = positiveNumber(model.maxInputTokens) ?? DEFAULT_CONTEXT_WINDOW;
	const maxOutput = positiveNumber(model.maxOutputTokens) ?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, maxInput);
	const name = typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id;
	return {
		id: model.id,
		name,
		family: model.family || slugify(name) || model.id,
		description: undefined,
		ownedBy: undefined,
		sourceLabel: 'Magnitude',
		contextWindow: maxInput + maxOutput,
		maxInputTokens: maxInput,
		maxOutputTokens: maxOutput,
		supportsTools: !!model.capabilities?.toolCalling,
		supportsImages: !!model.capabilities?.imageInput,
		supportsReasoningEffortParam: false,
		reasoning: undefined,
	};
}

export function buildModelTooltip(descriptor: ModelDescriptor): string {
	const lines: string[] = [descriptor.name];
	if (descriptor.description) {
		lines.push(descriptor.description);
	}
	const facts: string[] = [
		`${formatTokenCount(descriptor.contextWindow)} context`,
		`${formatTokenCount(descriptor.maxOutputTokens)} max output`,
	];
	facts.push(descriptor.supportsTools ? 'tools' : 'no tools');
	if (descriptor.supportsImages) {
		facts.push('images');
	}
	if (descriptor.reasoning) {
		facts.push(`reasoning: ${descriptor.reasoning.efforts.join(', ')}`);
	}
	lines.push(facts.join(' · '));
	lines.push(`Source: ${descriptor.sourceLabel}`);
	lines.push(`Model ID: ${descriptor.id}`);
	return lines.join('\n');
}

export function toVscodeModelInformation(
	descriptor: ModelDescriptor,
	options?: { detail?: string; magnitudeContext?: unknown }
): VscodeModelInformation {
	const info: VscodeModelInformation = {
		id: descriptor.id,
		name: descriptor.name,
		family: descriptor.family,
		version: '1.0.0',
		maxInputTokens: descriptor.maxInputTokens,
		maxOutputTokens: descriptor.maxOutputTokens,
		maxContextWindowTokens: descriptor.contextWindow,
		tooltip: buildModelTooltip(descriptor),
		capabilities: {
			imageInput: descriptor.supportsImages,
			toolCalling: descriptor.supportsTools,
		},
		isBYOK: true,
		isUserSelectable: true,
	};
	if (options?.detail) {
		info.detail = options.detail;
	}
	if (descriptor.reasoning) {
		info.configurationSchema = {
			properties: {
				reasoningEffort: buildReasoningEffortSchemaProperty(
					descriptor.reasoning.efforts,
					descriptor.reasoning.defaultEffort
				),
			},
		};
	}
	if (options?.magnitudeContext !== undefined) {
		info.magnitudeContext = options.magnitudeContext;
	}
	return info;
}

/**
 * Resolves the reasoning effort to send to Magnitude.
 * Explicit per-request value (model picker) wins over settings overrides.
 * Values the model does not advertise are ignored so the server picks its default.
 */
export function resolveReasoningEffort(
	descriptor: Pick<ModelDescriptor, 'id' | 'reasoning' | 'supportsReasoningEffortParam'>,
	explicit: string | undefined,
	overrides: Readonly<Record<string, string>> | undefined,
	modelName?: string
): string | undefined {
	const explicitEffort = normalizeEffort(explicit);
	const override = normalizeEffort(overrides?.[descriptor.id] ?? (modelName ? overrides?.[modelName] : undefined));
	const schemaDefault = descriptor.reasoning?.defaultEffort;

	// VS Code always sends the schema default with every request. Treat a value
	// equal to that default as "not explicitly chosen" so a settings override
	// still takes effect, while an actual picker selection wins over it.
	let requested: string | undefined;
	if (explicitEffort !== undefined && explicitEffort !== schemaDefault) {
		requested = explicitEffort;
	} else {
		requested = override ?? explicitEffort;
	}
	if (!requested) {
		return undefined;
	}
	if (descriptor.reasoning) {
		return descriptor.reasoning.efforts.includes(requested) ? requested : undefined;
	}
	return descriptor.supportsReasoningEffortParam ? requested : undefined;
}

function normalizeEffort(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}
