/**
 * VS Code LanguageModelChatProvider backed by a local Magnitude server.
 *
 * All VS Code API access goes through the injected `api` object so the
 * provider can be exercised with a fake API in unit tests.
 */

import type * as vscode from 'vscode';
import { MagnitudeClient, summarizeUsage, type ClientConfig, type ChatCompletionRequest } from './core/client';
import {
	DEFAULT_ENDPOINT,
	DEFAULT_TIMEOUT_MINUTES,
	configCacheKey,
	filterMagnitudeModels,
	resolveConfig,
	type ResolvedConfig,
} from './core/config';
import { convertMessages, convertTools, countImagesInMessage, flattenForTokenCount } from './core/convert';
import {
	MagnitudeConnectionError,
	MagnitudeHttpError,
	MagnitudeTimeoutError,
	isAbortLike,
} from './core/errors';
import type { MagnitudeHealth, MagnitudeModel } from './core/types';
import {
	descriptorFromMagnitude,
	descriptorFromVscodeInfo,
	resolveReasoningEffort,
	toVscodeModelInformation,
	type ModelDescriptor,
	type VscodeModelInformation,
} from './core/models';
import type { StreamEvent, NormalizedUsage } from './core/stream';
import { IMAGE_TOKEN_ESTIMATE, TokenEstimator } from './core/tokens';

export type VscodeApi = typeof vscode;

export interface ProviderLogger {
	info(message: string): void;
	warn(message: string): void;
	error(message: string): void;
	debug(message: string): void;
}

export interface ModelContext {
	readonly config: ResolvedConfig;
	readonly descriptor: ModelDescriptor;
}

export interface MagnitudeModelInformation extends VscodeModelInformation {
	magnitudeContext?: ModelContext;
}

export interface ProviderDependencies {
	/** Read environment variables. Defaults to `process.env`. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** Retry delay for background discovery when the server is unreachable. */
	readonly retryDelayMs?: number;
	readonly clientFactory?: (config: ClientConfig) => MagnitudeClient;
	readonly tokenEstimator?: TokenEstimator;
	readonly now?: () => number;
}

export interface MagnitudeStatus {
	readonly baseUrl: string;
	readonly reachable: boolean;
	readonly version?: string;
	readonly health?: MagnitudeHealth;
	readonly models?: readonly ModelDescriptor[];
	readonly error?: string;
	readonly lines: readonly string[];
}

const MODEL_LIST_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 3_000;
const COUNT_TOKENS_TIMEOUT_MS = 2_000;
const USAGE_MIME_TYPE = 'usage';
const DEFAULT_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 60_000;

interface ExtendedResponseOptions extends vscode.ProvideLanguageModelChatResponseOptions {
	readonly modelConfiguration?: Readonly<Record<string, unknown>>;
	readonly modelOptions?: Readonly<Record<string, unknown>>;
}

interface ThinkingPartConstructor {
	new (value: string | string[], id?: string, metadata?: Record<string, unknown>): unknown;
}

interface DataPartConstructor {
	new (data: Uint8Array, mimeType: string): unknown;
}

interface LanguageModelErrorStatics {
	NoPermissions?: (message?: string) => Error;
	NotFound?: (message?: string) => Error;
	Blocked?: (message?: string) => Error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

function formatDiscoveryError(error: unknown, baseUrl: string | undefined): string {
	if (error instanceof MagnitudeConnectionError) {
		return `Cannot reach Magnitude at ${error.baseUrl}${error.code ? ` (${error.code})` : ''}. Make sure Magnitude is running and the URL is correct.`;
	}
	if (error instanceof MagnitudeTimeoutError) {
		const seconds = Math.max(1, Math.round(error.timeoutMs / 1000));
		return `Magnitude at ${error.baseUrl} did not respond within ${seconds}s.`;
	}
	if (error instanceof MagnitudeHttpError) {
		return error.message;
	}
	if (error instanceof Error) {
		return error.message;
	}
	return `Cannot reach Magnitude${baseUrl ? ` at ${baseUrl}` : ''}: ${String(error)}`;
}

function readExplicitEffort(options: ExtendedResponseOptions): string | undefined {
	const fromConfiguration = options.modelConfiguration?.reasoningEffort;
	if (typeof fromConfiguration === 'string' && fromConfiguration.trim().length > 0) {
		return fromConfiguration.trim();
	}
	const fromModelOptions = options.modelOptions?.reasoningEffort;
	if (typeof fromModelOptions === 'string' && fromModelOptions.trim().length > 0) {
		return fromModelOptions.trim();
	}
	return undefined;
}

export class MagnitudeChatProvider implements vscode.LanguageModelChatProvider<MagnitudeModelInformation> {
	readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;

	private readonly emitter: vscode.EventEmitter<void>;
	private readonly logger: ProviderLogger;
	private readonly env: Readonly<Record<string, string | undefined>>;
	private readonly clientFactory: (config: ClientConfig) => MagnitudeClient;
	private readonly tokens: TokenEstimator;
	private readonly retryBaseDelayMs: number;
	private readonly now: () => number;

	private lastModels: { key: string; descriptors: readonly ModelDescriptor[] } | undefined;
	private lastResolvedConfig: ResolvedConfig | undefined;
	private lastSilentFailure: string | undefined;
	private retryTimer: NodeJS.Timeout | undefined;
	private currentRetryDelayMs: number;
	private disposed = false;
	private warnedThinkingUnsupported = false;

	constructor(
		private readonly api: VscodeApi,
		logger: ProviderLogger,
		dependencies: ProviderDependencies = {},
	) {
		this.logger = logger;
		this.emitter = new api.EventEmitter<void>();
		this.onDidChangeLanguageModelChatInformation = this.emitter.event;
		this.env = dependencies.env ?? process.env;
		this.clientFactory = dependencies.clientFactory ?? (config => new MagnitudeClient(config, logger));
		this.tokens = dependencies.tokenEstimator ?? new TokenEstimator();
		this.retryBaseDelayMs = dependencies.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
		this.currentRetryDelayMs = this.retryBaseDelayMs;
		this.now = dependencies.now ?? (() => Date.now());
	}

	dispose(): void {
		this.disposed = true;
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
		}
		this.emitter.dispose();
	}

	/** Tells VS Code to re-resolve the models contributed by this provider. */
	refresh(): void {
		this.lastSilentFailure = undefined;
		this.resetRetryBackoff();
		this.clearRetryTimer();
		this.logger.info('Refreshing Magnitude models.');
		this.emitter.fire();
	}

	private resetRetryBackoff(): void {
		this.currentRetryDelayMs = this.retryBaseDelayMs;
	}

	private clearRetryTimer(): void {
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
		}
	}

	private scheduleRetry(): void {
		if (this.disposed || this.retryTimer) {
			return;
		}
		const delay = this.currentRetryDelayMs;
		this.currentRetryDelayMs = Math.min(MAX_RETRY_DELAY_MS, Math.round(this.currentRetryDelayMs * 1.5));
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			if (this.disposed) {
				return;
			}
			this.logger.debug('Retrying Magnitude model discovery.');
			this.emitter.fire();
		}, delay);
		this.retryTimer.unref?.();
	}

	private readSettings(): Record<string, unknown> {
		try {
			const settings = this.api.workspace.getConfiguration('magnitude');
			return {
				endpoint: settings.get<string>('endpoint'),
				headers: settings.get<Record<string, unknown>>('headers'),
				inferenceTimeoutMinutes: settings.get<number>('inferenceTimeoutMinutes'),
				reasoningEffortOverrides: settings.get<Record<string, unknown>>('reasoningEffortOverrides'),
			};
		} catch {
			return {};
		}
	}

	private resolveConfig(providerConfiguration: unknown): ResolvedConfig {
		return resolveConfig(providerConfiguration, this.readSettings(), this.env);
	}

	private createClient(config: Pick<ResolvedConfig, 'baseUrl' | 'apiKey' | 'headers'>): MagnitudeClient {
		return this.clientFactory({ baseUrl: config.baseUrl, apiKey: config.apiKey, headers: config.headers });
	}

	private linkToken(token: vscode.CancellationToken): { readonly signal: AbortSignal; dispose(): void } {
		const controller = new AbortController();
		if (token.isCancellationRequested) {
			controller.abort();
		}
		const subscription = token.onCancellationRequested(() => controller.abort());
		return {
			signal: controller.signal,
			dispose: () => subscription.dispose(),
		};
	}

	private toModelInformation(descriptor: ModelDescriptor, config: ResolvedConfig): MagnitudeModelInformation {
		const base = toVscodeModelInformation(descriptor, { detail: descriptor.sourceLabel });
		return {
			...base,
			magnitudeContext: { config, descriptor },
		};
	}

	private async loadModels(
		config: ResolvedConfig,
		options: { silent: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<ModelDescriptor[]> {
		const key = configCacheKey(config);
		const client = this.createClient(config);
		try {
			const rawModels = await client.listModels({
				signal: options.signal,
				timeoutMs: options.timeoutMs ?? MODEL_LIST_TIMEOUT_MS,
			});
			const descriptors = this.mapModels(rawModels, config);
			this.lastModels = { key, descriptors };
			this.lastSilentFailure = undefined;
			this.resetRetryBackoff();
			this.clearRetryTimer();
			this.logger.info(`Discovered ${descriptors.length} model(s) from Magnitude at ${config.baseUrl}.`);
			for (const descriptor of descriptors) {
				this.logger.debug(
					`Model ${descriptor.id}: name="${descriptor.name}", context=${descriptor.contextWindow}, maxOutput=${descriptor.maxOutputTokens}, `
					+ `tools=${descriptor.supportsTools}, images=${descriptor.supportsImages}, `
					+ `reasoning=${descriptor.reasoning ? descriptor.reasoning.efforts.join('|') : 'none'}.`
				);
			}
			return descriptors;
		} catch (error) {
			if (isAbortLike(error)) {
				throw error;
			}
			const message = formatDiscoveryError(error, config.baseUrl);
			if (options.silent) {
				if (this.lastSilentFailure !== message) {
					this.logger.warn(`Magnitude model discovery failed for ${config.baseUrl}: ${message}`);
					this.lastSilentFailure = message;
				} else {
					this.logger.debug(`Magnitude model discovery still failing for ${config.baseUrl}: ${message}`);
				}
				this.scheduleRetry();
				if (this.lastModels?.key === key) {
					return [...this.lastModels.descriptors];
				}
				return [];
			}
			throw new Error(message);
		}
	}

	private mapModels(rawModels: readonly MagnitudeModel[], config: ResolvedConfig): ModelDescriptor[] {
		const seen = new Set<string>();
		const descriptors: ModelDescriptor[] = [];
		const all: ModelDescriptor[] = [];
		for (const model of rawModels) {
			const trimmedId = model.id.trim();
			if (seen.has(trimmedId)) {
				continue;
			}
			seen.add(trimmedId);
			all.push(descriptorFromMagnitude({ ...model, id: trimmedId }));
		}
		if (!config.models || config.models.length === 0) {
			return all;
		}
		const selectedIds = new Set(filterMagnitudeModels(all, config.models).map(model => model.id));
		for (const model of all) {
			if (!selectedIds.has(model.id)) {
				continue;
			}
			descriptors.push(model);
		}
		if (descriptors.length === 0 && all.length > 0) {
			this.logger.warn(
				`The configured model filter [${config.models.join(', ')}] matched none of the ${all.length} model(s) exposed by Magnitude.`
			);
		}
		return descriptors;
	}

	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		token: vscode.CancellationToken,
	): Promise<MagnitudeModelInformation[]> {
		const providerConfiguration = (options as vscode.PrepareLanguageModelChatModelOptions & { configuration?: unknown } | undefined)?.configuration;
		let config: ResolvedConfig;
		try {
			config = this.resolveConfig(providerConfiguration);
		} catch (error) {
			const message = errorMessage(error);
			this.logger.error(`Invalid Magnitude configuration: ${message}`);
			if (options.silent) {
				return [];
			}
			throw error instanceof Error ? error : new Error(message);
		}
		this.lastResolvedConfig = config;

		const linked = this.linkToken(token);
		try {
			const descriptors = await this.loadModels(config, { silent: options.silent, signal: linked.signal });
			if (token.isCancellationRequested) {
				return [];
			}
			return descriptors.map(descriptor => this.toModelInformation(descriptor, config));
		} catch (error) {
			if (token.isCancellationRequested || isAbortLike(error)) {
				return [];
			}
			const message = formatDiscoveryError(error, config.baseUrl);
			this.logger.error(`Unable to list Magnitude models: ${message}`);
			if (options.silent) {
				return [];
			}
			throw new Error(message);
		} finally {
			linked.dispose();
		}
	}

	private contextForModel(model: MagnitudeModelInformation): ModelContext {
		const embedded = model.magnitudeContext;
		if (embedded && embedded.config && embedded.descriptor) {
			const config = embedded.config;
			const merged: ResolvedConfig = {
				...config,
				// Workspace settings for timeouts and effort overrides remain live.
				timeoutMs: this.resolveTimeoutMs(config.timeoutMs),
				reasoningOverrides: { ...config.reasoningOverrides, ...this.readReasoningOverrides() },
			};
			return { config: merged, descriptor: embedded.descriptor };
		}
		const config = this.lastResolvedConfig ?? this.resolveConfig(undefined);
		return {
			config,
			descriptor: embedded?.descriptor ?? descriptorFromVscodeInfo(model),
		};
	}

	private resolveTimeoutMs(embeddedTimeoutMs: number): number {
		try {
			const raw = this.api.workspace.getConfiguration('magnitude').get<number>('inferenceTimeoutMinutes');
			if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
				return Math.round(Math.min(60, Math.max(1, raw)) * 60_000);
			}
		} catch {
			// Fall back to the timeout resolved with the provider configuration.
		}
		return embeddedTimeoutMs > 0 ? embeddedTimeoutMs : DEFAULT_TIMEOUT_MINUTES * 60_000;
	}

	private readReasoningOverrides(): Record<string, string> {
		try {
			const raw = this.api.workspace.getConfiguration('magnitude').get<Record<string, unknown>>('reasoningEffortOverrides');
			if (!isRecord(raw)) {
				return {};
			}
			const out: Record<string, string> = {};
			for (const [key, value] of Object.entries(raw)) {
				if (typeof value === 'string' && value.trim().length > 0 && key.trim().length > 0) {
					out[key.trim()] = value.trim();
				}
			}
			return out;
		} catch {
			return {};
		}
	}

	async provideLanguageModelChatResponse(
		model: MagnitudeModelInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		if (token.isCancellationRequested) {
			throw new this.api.CancellationError();
		}

		const context = this.contextForModel(model);
		const { config, descriptor } = context;
		const openAiMessages = convertMessages(messages as readonly { role: number; content: ReadonlyArray<unknown> }[]);
		if (openAiMessages.length === 0) {
			throw new Error('There are no messages to send to Magnitude.');
		}
		const tools = convertTools(options.tools);
		const extendedOptions = options as ExtendedResponseOptions;
		const explicitEffort = readExplicitEffort(extendedOptions);
		const effort = resolveReasoningEffort(descriptor, explicitEffort, config.reasoningOverrides, model.name);
		const requiredToolMode = (this.api as unknown as { LanguageModelChatToolMode?: { Required?: number } }).LanguageModelChatToolMode?.Required ?? 2;
		const toolChoice = tools ? (options.toolMode === requiredToolMode ? 'required' : 'auto') : undefined;

		const request: ChatCompletionRequest = {
			model: model.id,
			messages: openAiMessages,
			...(tools ? { tools, tool_choice: toolChoice } : {}),
			...(effort ? { reasoning_effort: effort } : {}),
		};

		const ThinkingCtor = (this.api as unknown as { LanguageModelThinkingPart?: ThinkingPartConstructor }).LanguageModelThinkingPart;
		const DataPartCtor = (this.api as unknown as { LanguageModelDataPart?: DataPartConstructor }).LanguageModelDataPart;
		const report = (part: unknown): void => {
			(progress as unknown as { report(value: unknown): void }).report(part);
		};

		const startedAt = this.now();
		let firstTokenAt: number | undefined;
		let thinkingActive = false;
		let thinkingChars = 0;
		let textChars = 0;
		let toolCalls = 0;
		let finishReason: string | undefined;
		let usage: NormalizedUsage | undefined;
		let emittedAny = false;

		const endThinking = (): void => {
			if (thinkingActive && ThinkingCtor) {
				report(new ThinkingCtor('', '', { vscode_reasoning_done: true }));
			}
			thinkingActive = false;
		};

		const onEvent = (event: StreamEvent): void => {
			switch (event.type) {
				case 'reasoning': {
					thinkingChars += event.text.length;
					if (ThinkingCtor) {
						firstTokenAt ??= this.now();
						report(new ThinkingCtor(event.text));
						thinkingActive = true;
						emittedAny = true;
					} else if (!this.warnedThinkingUnsupported) {
						this.warnedThinkingUnsupported = true;
						this.logger.warn('Magnitude returned reasoning, but this VS Code version does not expose LanguageModelThinkingPart. Reasoning output is hidden.');
					}
					break;
				}
				case 'text': {
					firstTokenAt ??= this.now();
					endThinking();
					textChars += event.text.length;
					emittedAny = true;
					report(new this.api.LanguageModelTextPart(event.text));
					break;
				}
				case 'toolCall': {
					firstTokenAt ??= this.now();
					endThinking();
					toolCalls++;
					emittedAny = true;
					report(new this.api.LanguageModelToolCallPart(event.callId, event.name, event.input));
					break;
				}
				case 'usage': {
					usage = event.usage;
					break;
				}
				case 'finish': {
					finishReason = event.reason;
					break;
				}
			}
		};

		const linked = this.linkToken(token);
		const client = this.createClient(config);
		const requestSummary = `model=${model.id}, messages=${openAiMessages.length}, tools=${tools?.length ?? 0}, toolMode=${options.toolMode ?? 'auto'}, effort=${effort ?? 'default'}`;
		try {
			this.logger.info(`Sending chat request to Magnitude at ${config.baseUrl} (${requestSummary}).`);
			await client.streamChatCompletion(request, onEvent, {
				signal: linked.signal,
				timeoutMs: config.timeoutMs,
			});

			if (token.isCancellationRequested) {
				throw new this.api.CancellationError();
			}
			endThinking();

			if (usage) {
				if (DataPartCtor) {
					const payload = {
						prompt_tokens: usage.promptTokens,
						completion_tokens: usage.completionTokens,
						total_tokens: usage.totalTokens,
						...(usage.cachedTokens !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cachedTokens } } : {}),
					};
					report(new DataPartCtor(new TextEncoder().encode(JSON.stringify(payload)), USAGE_MIME_TYPE));
				}
				if (!tools || tools.length === 0) {
					const chars = messages.reduce((sum, message) => sum + flattenForTokenCount(message as Parameters<typeof flattenForTokenCount>[0]).length, 0);
					this.tokens.observe(chars, usage.promptTokens);
				}
			}

			const elapsed = this.now() - startedAt;
			const firstToken = firstTokenAt !== undefined ? `, first output ${firstTokenAt - startedAt}ms` : '';
			this.logger.info(
				`Completed ${model.id} in ${elapsed}ms (finish=${finishReason ?? 'unknown'}, usage=${summarizeUsage(usage)}, `
				+ `text=${textChars} chars, reasoning=${thinkingChars} chars, toolCalls=${toolCalls}${firstToken}).`
			);
			if (!emittedAny && !usage) {
				this.logger.warn(`Magnitude returned an empty response for ${model.id} (finish=${finishReason ?? 'unknown'}).`);
			}
		} catch (error) {
			if (isAbortLike(error) || token.isCancellationRequested || this.isCancellationError(error)) {
				this.logger.info(`Chat request for ${model.id} was cancelled.`);
				throw this.isCancellationError(error) ? error : new this.api.CancellationError();
			}
			this.logger.error(`Chat request for ${model.id} failed: ${errorMessage(error)}`);
			throw this.mapResponseError(error, config, model);
		} finally {
			linked.dispose();
		}
	}

	private isCancellationError(error: unknown): error is Error {
		const ErrorClass = this.api.CancellationError as unknown;
		return typeof ErrorClass === 'function' && error instanceof (ErrorClass as new (...args: never[]) => Error);
	}

	private makeLanguageModelError(kind: 'NoPermissions' | 'NotFound' | 'Blocked', message: string): Error | undefined {
		const ErrorClass = (this.api as unknown as { LanguageModelError?: LanguageModelErrorStatics }).LanguageModelError;
		const factory = ErrorClass?.[kind];
		if (!ErrorClass || typeof factory !== 'function') {
			return undefined;
		}
		try {
			return factory.call(ErrorClass, message);
		} catch {
			return undefined;
		}
	}

	private mapResponseError(error: unknown, config: ResolvedConfig, model: MagnitudeModelInformation): Error {
		if (error instanceof MagnitudeTimeoutError) {
			const seconds = Math.max(1, Math.round(error.timeoutMs / 1000));
			return new Error(
				`Magnitude at ${config.baseUrl} did not respond within ${seconds}s while waiting for ${model.name}. `
				+ 'The first request after Magnitude starts can take minutes while the model loads. '
				+ 'Check Magnitude, or raise "magnitude.inferenceTimeoutMinutes" in settings.'
			);
		}
		if (error instanceof MagnitudeConnectionError) {
			return new Error(
				`Cannot reach Magnitude at ${config.baseUrl}${error.code ? ` (${error.code})` : ''}. `
				+ 'Make sure Magnitude is running and the URL is correct.'
			);
		}
		if (error instanceof MagnitudeHttpError) {
			if (error.status === 401 || error.status === 403) {
				const message = `Magnitude rejected the request (HTTP ${error.status}). Check the API key configured for the Magnitude provider in Manage Models, or MAGNITUDE_API_KEY.`;
				return this.makeLanguageModelError('NoPermissions', message) ?? new Error(`${message} ${error.message}`);
			}
			if (error.status === 404) {
				return this.makeLanguageModelError('NotFound', error.message) ?? new Error(error.message);
			}
			return new Error(error.message);
		}
		if (error instanceof Error) {
			return error;
		}
		return new Error(String(error));
	}

	async provideTokenCount(
		model: MagnitudeModelInformation,
		input: string | vscode.LanguageModelChatRequestMessage,
		token: vscode.CancellationToken,
	): Promise<number> {
		const text = flattenForTokenCount(input as Parameters<typeof flattenForTokenCount>[0]);
		const images = countImagesInMessage(input as Parameters<typeof countImagesInMessage>[0]);
		if (text.length === 0 && images === 0) {
			return 0;
		}
		const cached = this.tokens.getCached(model.id, text, images);
		if (cached !== undefined) {
			return cached;
		}
		if (text.length > 0 && !token.isCancellationRequested && this.tokens.shouldTryRemote(this.now())) {
			let config: ResolvedConfig;
			try {
				config = this.contextForModel(model).config;
			} catch {
				return this.tokens.estimate(text, images);
			}
			const role = typeof input === 'object' && input !== null && (input as { role?: number }).role === 2 ? 'assistant' : 'user';
			const client = this.createClient(config);
			const counted = await client.countTokens(model.id, [{ role, content: text }], { timeoutMs: COUNT_TOKENS_TIMEOUT_MS });
			if (counted !== undefined) {
				this.tokens.noteRemoteSuccess();
				const total = counted + images * IMAGE_TOKEN_ESTIMATE;
				this.tokens.setCached(model.id, text, images, total);
				this.tokens.observe(text.length, counted);
				return total;
			}
			this.tokens.noteRemoteFailure(this.now());
		}
		return this.tokens.estimate(text, images);
	}

	/** Collects a human-readable diagnostic snapshot for the status command. */
	async getStatus(): Promise<MagnitudeStatus> {
		let config: ResolvedConfig;
		try {
			config = this.lastResolvedConfig ?? this.resolveConfig(undefined);
		} catch (error) {
			const message = errorMessage(error);
			return { baseUrl: DEFAULT_ENDPOINT, reachable: false, error: message, lines: [`Magnitude configuration error: ${message}`] };
		}
		const client = this.createClient(config);
		const [healthResult, modelsResult] = await Promise.allSettled([
			client.getHealth({ timeoutMs: HEALTH_TIMEOUT_MS }),
			client.listModels({ timeoutMs: MODEL_LIST_TIMEOUT_MS }),
		]);
		const health = healthResult.status === 'fulfilled' ? healthResult.value : undefined;
		const rawModels = modelsResult.status === 'fulfilled' ? modelsResult.value : undefined;
		const descriptors = rawModels ? this.mapModels(rawModels, config) : undefined;
		const reachable = health !== undefined || descriptors !== undefined;

		const lines: string[] = [`Magnitude URL: ${config.baseUrl}`];
		if (health) {
			const version = typeof health.version === 'string' ? health.version : health.version !== undefined ? String(health.version) : undefined;
			lines.push(`Health: OK${version ? ` (version ${version})` : ''}${health.service ? `, service ${health.service}` : ''}`);
			lines.push(`Health details: ${JSON.stringify(health)}`);
		} else {
			lines.push(`Health: unavailable (${formatDiscoveryError((healthResult as PromiseRejectedResult).reason, config.baseUrl)})`);
		}
		if (descriptors) {
			lines.push(`Models: ${descriptors.length} available from Magnitude`);
			for (const descriptor of descriptors) {
				lines.push(
					`- ${descriptor.name} [${descriptor.id}]: context=${descriptor.contextWindow}, maxOutput=${descriptor.maxOutputTokens}, `
					+ `tools=${descriptor.supportsTools}, images=${descriptor.supportsImages}, `
					+ `reasoning=${descriptor.reasoning ? descriptor.reasoning.efforts.join('|') : 'none'}`
				);
			}
		} else {
			lines.push(`Models: unavailable (${formatDiscoveryError((modelsResult as PromiseRejectedResult).reason, config.baseUrl)})`);
		}

		if (!reachable) {
			const error = formatDiscoveryError((modelsResult.status === 'rejected' ? modelsResult.reason : (healthResult as PromiseRejectedResult).reason), config.baseUrl);
			return { baseUrl: config.baseUrl, reachable, error, health, models: descriptors, lines };
		}
		const version = health && typeof health.version === 'string' ? health.version : undefined;
		return { baseUrl: config.baseUrl, reachable, version, health, models: descriptors, lines };
	}
}
