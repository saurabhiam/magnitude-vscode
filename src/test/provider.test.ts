import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type * as vscode from 'vscode';
import {
    MagnitudeChatProvider,
    type MagnitudeModelInformation,
    type ProviderLogger,
    type VscodeApi,
} from '../provider';
import {
    MagnitudeClient,
    type ChatCompletionRequest,
    type ClientConfig,
    type CountTokensMessage,
} from '../core/client';
import {
    MagnitudeConnectionError,
    MagnitudeHttpError,
    MagnitudeTimeoutError,
    RequestAbortedError,
} from '../core/errors';
import { TokenEstimator } from '../core/tokens';
import type { MagnitudeHealth, MagnitudeModel } from '../core/types';
import type { StreamEvent } from '../core/stream';

class FakeEventEmitter<T> {
    private readonly listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void): { dispose(): void } => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    };

    fire(event: T): void {
        for (const listener of [...this.listeners]) {
            listener(event);
        }
    }

    dispose(): void {
        this.listeners.clear();
    }
}

class FakeCancellationError extends Error {
    constructor(message = 'Canceled') {
        super(message);
        this.name = 'Canceled';
    }
}

class FakeLanguageModelError extends Error {
    readonly code: string;
    constructor(code: string, message?: string) {
        super(message ?? code);
        this.name = 'LanguageModelError';
        this.code = code;
    }

    static NoPermissions(message?: string): FakeLanguageModelError {
        return new FakeLanguageModelError('NoPermissions', message);
    }

    static NotFound(message?: string): FakeLanguageModelError {
        return new FakeLanguageModelError('NotFound', message);
    }

    static Blocked(message?: string): FakeLanguageModelError {
        return new FakeLanguageModelError('Blocked', message);
    }
}

class FakeTextPart {
    constructor(readonly value: string) {}
}

class FakeToolCallPart {
    constructor(readonly callId: string, readonly name: string, readonly input: object) {}
}

class FakeDataPart {
    constructor(readonly data: Uint8Array, readonly mimeType: string) {}
}

class FakeThinkingPart {
    constructor(
        readonly value: string | string[],
        readonly id?: string,
        readonly metadata?: Record<string, unknown>,
    ) {}
}

class FakeToken {
    private isCancelled = false;
    private readonly listeners = new Set<() => void>();

    get isCancellationRequested(): boolean {
        return this.isCancelled;
    }

    onCancellationRequested(listener: () => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    cancel(): void {
        if (this.isCancelled) {
            return;
        }
        this.isCancelled = true;
        for (const listener of [...this.listeners]) {
            listener();
        }
    }
}

class FakeWorkspace {
    settings: Record<string, unknown> = {};

    getConfiguration(_section: string): { get<T>(key: string, defaultValue?: T): T | undefined } {
        return {
            get: <T>(key: string, defaultValue?: T): T | undefined => (
                key in this.settings ? this.settings[key] as T : defaultValue
            ),
        };
    }
}

function createFakeApi(options?: { thinking?: boolean }): { api: VscodeApi; workspace: FakeWorkspace } {
    const workspace = new FakeWorkspace();
    const api: Record<string, unknown> = {
        EventEmitter: FakeEventEmitter,
        CancellationError: FakeCancellationError,
        LanguageModelError: FakeLanguageModelError,
        LanguageModelTextPart: FakeTextPart,
        LanguageModelToolCallPart: FakeToolCallPart,
        LanguageModelDataPart: FakeDataPart,
        LanguageModelChatToolMode: { Auto: 1, Required: 2 },
        workspace: {
            getConfiguration: (section: string) => workspace.getConfiguration(section),
        },
    };
    if (options?.thinking) {
        api.LanguageModelThinkingPart = FakeThinkingPart;
    }
    return { api: api as unknown as VscodeApi, workspace };
}

interface LogEntry {
    readonly level: 'info' | 'warn' | 'error' | 'debug';
    readonly message: string;
}

function createLogger(): { logger: ProviderLogger; entries: LogEntry[]; text(): string } {
    const entries: LogEntry[] = [];
    const push = (level: LogEntry['level']) => (message: string) => entries.push({ level, message });
    return {
        entries,
        logger: {
            info: push('info'),
            warn: push('warn'),
            error: push('error'),
            debug: push('debug'),
        },
        text: () => entries.map(entry => `${entry.level}: ${entry.message}`).join('\n'),
    };
}

function createToken(): { token: FakeToken; vscodeToken: vscode.CancellationToken } {
    const token = new FakeToken();
    return { token, vscodeToken: token as unknown as vscode.CancellationToken };
}

function createProgress(): {
    parts: unknown[];
    progress: vscode.Progress<vscode.LanguageModelResponsePart>;
    report(part: unknown): void;
} {
    const parts: unknown[] = [];
    const report = (part: unknown): void => {
        parts.push(part);
    };
    return {
        parts,
        report,
        progress: { report } as unknown as vscode.Progress<vscode.LanguageModelResponsePart>,
    };
}

class FakeClient {
    config: ClientConfig = { baseUrl: 'http://127.0.0.1:10100', apiKey: '', headers: {} };
    modelsResponse: MagnitudeModel[] = [];
    modelsError: unknown;
    listCalls = 0;
    lastListOptions: unknown;
    chatCalls: Array<{ request: ChatCompletionRequest; options: { signal?: AbortSignal; timeoutMs?: number } | undefined }> = [];
    chatImpl: ((
        request: ChatCompletionRequest,
        onEvent: (event: StreamEvent) => void,
        options: { signal?: AbortSignal; timeoutMs?: number } | undefined,
    ) => Promise<void> | void) | undefined;
    countCalls: Array<{ modelId: string; messages: readonly CountTokensMessage[]; options: unknown }> = [];
    countImpl: ((modelId: string, messages: readonly CountTokensMessage[]) => Promise<number | undefined> | number | undefined) | undefined;
    healthResponse: MagnitudeHealth = { service: 'magnitude', version: '0.3.28' };
    healthError: unknown;
    healthCalls = 0;

    async listModels(options?: unknown): Promise<MagnitudeModel[]> {
        this.listCalls++;
        this.lastListOptions = options;
        if (this.modelsError) {
            throw this.modelsError;
        }
        return this.modelsResponse;
    }

    async streamChatCompletion(
        request: ChatCompletionRequest,
        onEvent: (event: StreamEvent) => void,
        options?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<void> {
        this.chatCalls.push({ request, options });
        if (!this.chatImpl) {
            throw new Error('No chat implementation configured.');
        }
        await this.chatImpl(request, onEvent, options);
    }

    async countTokens(
        modelId: string,
        messages: readonly CountTokensMessage[],
        options?: unknown,
    ): Promise<number | undefined> {
        this.countCalls.push({ modelId, messages, options });
        if (this.countImpl) {
            return this.countImpl(modelId, messages);
        }
        return undefined;
    }

    async getHealth(): Promise<MagnitudeHealth> {
        this.healthCalls++;
        if (this.healthError) {
            throw this.healthError;
        }
        return this.healthResponse;
    }
}

const magnitudeModels: MagnitudeModel[] = [
    {
        id: 'local:qwen:hash1',
        owned_by: 'magnitude',
        name: 'Qwen 35B',
        description: 'Qwen local model',
        context_length: 131072,
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
        supported_parameters: ['max_tokens', 'tools', 'tool_choice', 'reasoning', 'reasoning_effort'],
        reasoning: { supported_efforts: ['none', 'high'], default_effort: 'high', default_enabled: true, mandatory: false },
        top_provider: { context_length: 131072, max_completion_tokens: 32768 },
    },
    {
        id: 'hf:org/gemma.gguf',
        owned_by: 'huggingface-cache',
        name: 'Gemma 4',
        description: 'Gemma local model',
        context_length: 262144,
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: ['max_tokens', 'tools'],
        top_provider: { context_length: 262144, max_completion_tokens: 16384 },
    },
];

interface Harness {
    provider: MagnitudeChatProvider;
    fake: FakeClient;
    api: VscodeApi;
    workspace: FakeWorkspace;
    logger: ProviderLogger;
    entries: LogEntry[];
    configs: ClientConfig[];
    text: () => string;
}

function createHarness(options?: { thinking?: boolean; retryDelayMs?: number; env?: Record<string, string | undefined> }): Harness {
    const { api, workspace } = createFakeApi(options);
    const { logger, entries, text } = createLogger();
    const fake = new FakeClient();
    fake.modelsResponse = magnitudeModels;
    const configs: ClientConfig[] = [];
    const provider = new MagnitudeChatProvider(api, logger, {
        env: options?.env ?? {},
        retryDelayMs: options?.retryDelayMs ?? 5_000,
        tokenEstimator: new TokenEstimator(),
        clientFactory: config => {
            configs.push(config);
            fake.config = config;
            return fake as unknown as MagnitudeClient;
        },
    });
    return { provider, fake, api, workspace, logger, entries, configs, text };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('Timed out waiting for condition.');
        }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

async function discover(harness: Harness, configuration?: Record<string, unknown>): Promise<MagnitudeModelInformation[]> {
    const { vscodeToken } = createToken();
    return harness.provider.provideLanguageModelChatInformation(
        { silent: true, configuration } as never,
        vscodeToken,
    );
}

test('provideLanguageModelChatInformation discovers models with provider group config', async () => {
    const harness = createHarness();
    harness.workspace.settings = {
        endpoint: 'http://settings-host:10100',
        inferenceTimeoutMinutes: 15,
    };
    const infos = await discover(harness, {
        url: 'http://group-host:20200/inference/v1',
        apiKey: 'group-key',
        headers: { 'X-Group': '1' },
        models: [],
    });

    assert.equal(harness.fake.listCalls, 1);
    assert.equal(harness.configs[0]?.baseUrl, 'http://group-host:20200');
    assert.equal(harness.configs[0]?.apiKey, 'group-key');
    assert.deepEqual(harness.configs[0]?.headers, { 'X-Group': '1' });

    assert.equal(infos.length, 2);
    const qwen = infos[0]!;
    assert.equal(qwen.id, 'local:qwen:hash1');
    assert.equal(qwen.name, 'Qwen 35B');
    assert.equal(qwen.detail, 'Magnitude');
    assert.equal(qwen.maxInputTokens, 131072 - 32768);
    assert.equal(qwen.maxOutputTokens, 32768);
    assert.equal(qwen.maxContextWindowTokens, 131072);
    assert.equal(qwen.capabilities.toolCalling, true);
    assert.equal(qwen.capabilities.imageInput, true);
    assert.equal(qwen.isBYOK, true);
    assert.equal(qwen.magnitudeContext?.config.baseUrl, 'http://group-host:20200');
    assert.equal(qwen.magnitudeContext?.config.timeoutMs, 15 * 60_000);
    assert.equal(qwen.magnitudeContext?.descriptor.id, 'local:qwen:hash1');
    assert.equal(infos[1]?.detail, 'Hugging Face');
    assert.equal(infos[1]?.capabilities.imageInput, false);
    assert.equal(infos[1]?.configurationSchema, undefined);
    assert.ok(qwen.configurationSchema);
});

test('configured model filter matches IDs and names and warns when nothing matches', async () => {
    const harness = createHarness();
    const filtered = await discover(harness, { models: ['gemma 4'] });
    assert.deepEqual(filtered.map(model => model.id), ['hf:org/gemma.gguf']);

    const byId = await discover(harness, { models: ['local:qwen:hash1', 'nope'] });
    assert.deepEqual(byId.map(model => model.id), ['local:qwen:hash1']);

    const none = await discover(harness, { models: ['does-not-exist'] });
    assert.deepEqual(none, []);
    assert.match(harness.text(), /matched none of the 2 model\(s\)/);
});

test('duplicate model IDs are deduplicated', async () => {
    const harness = createHarness();
    harness.fake.modelsResponse = [magnitudeModels[0]!, magnitudeModels[0]!, magnitudeModels[1]!];
    const infos = await discover(harness);
    assert.deepEqual(infos.map(model => model.id), ['local:qwen:hash1', 'hf:org/gemma.gguf']);
});

test('silent discovery failure returns cached models and schedules a retry', async () => {
    const harness = createHarness({ retryDelayMs: 10 });
    let changeEvents = 0;
    harness.provider.onDidChangeLanguageModelChatInformation(() => {
        changeEvents++;
    });
    const initial = await discover(harness);
    assert.equal(initial.length, 2);

    harness.fake.modelsError = new MagnitudeConnectionError('http://127.0.0.1:10100', 'ECONNREFUSED', 'refused');
    const cached = await harness.provider.provideLanguageModelChatInformation(
        { silent: true } as never,
        createToken().vscodeToken,
    );
    assert.equal(cached.length, 2);
    assert.match(harness.text(), /model discovery failed/);

    await waitFor(() => changeEvents > 0);
    harness.provider.dispose();
});

test('silent discovery failure without cache returns empty and non-silent throws', async () => {
    const harness = createHarness({ retryDelayMs: 60_000 });
    harness.fake.modelsError = new MagnitudeConnectionError('http://127.0.0.1:10100', 'ECONNREFUSED', 'refused');
    const empty = await harness.provider.provideLanguageModelChatInformation(
        { silent: true } as never,
        createToken().vscodeToken,
    );
    assert.deepEqual(empty, []);

    await assert.rejects(
        harness.provider.provideLanguageModelChatInformation({ silent: false } as never, createToken().vscodeToken),
        /Cannot reach Magnitude at http:\/\/127\.0\.0\.1:10100 \(ECONNREFUSED\)\. Make sure Magnitude is running/,
    );
    harness.provider.dispose();
});

test('invalid URL configuration is silent-empty in silent mode and throws otherwise', async () => {
    const harness = createHarness();
    const silent = await harness.provider.provideLanguageModelChatInformation(
        { silent: true, configuration: { url: 'ftp://bad' } } as never,
        createToken().vscodeToken,
    );
    assert.deepEqual(silent, []);
    await assert.rejects(
        harness.provider.provideLanguageModelChatInformation(
            { silent: false, configuration: { url: 'ftp://bad' } } as never,
            createToken().vscodeToken,
        ),
        /http or https/,
    );
});

test('discovery respects cancellation', async () => {
    const harness = createHarness();
    const { token, vscodeToken } = createToken();
    let observedSignal: AbortSignal | undefined;
    harness.fake.listModels = async (options?: { signal?: AbortSignal }) => {
        observedSignal = options?.signal;
        token.cancel();
        return magnitudeModels;
    };
    const infos = await harness.provider.provideLanguageModelChatInformation({ silent: true } as never, vscodeToken);
    assert.deepEqual(infos, []);
    assert.equal(observedSignal?.aborted, true);
});

test('streaming response emits thinking, text, tool call and usage parts', async () => {
    const harness = createHarness({ thinking: true });
    const [model] = await discover(harness);
    assert.ok(model);
    harness.workspace.settings.inferenceTimeoutMinutes = 20;

    harness.fake.chatImpl = (_request, onEvent, options) => {
        assert.ok(options?.signal instanceof AbortSignal);
        assert.equal(options?.signal?.aborted, false);
        assert.equal(options?.timeoutMs, 20 * 60_000);
        onEvent({ type: 'reasoning', text: 'plan ' });
        onEvent({ type: 'reasoning', text: 'more' });
        onEvent({ type: 'text', text: 'Hello' });
        onEvent({ type: 'toolCall', callId: 'call_1', name: 'lookup', input: { q: 'x' } });
        onEvent({ type: 'usage', usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17, cachedTokens: 3 } });
        onEvent({ type: 'finish', reason: 'tool_calls' });
    };

    const progress = createProgress();
    const messages = [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }];
    await harness.provider.provideLanguageModelChatResponse(
        model,
        messages as never,
        {
            tools: [
                { name: 'lookup', description: 'Look up', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
                { name: 'other', description: 'Other' },
            ],
            toolMode: 2,
            modelConfiguration: { reasoningEffort: 'none' },
            modelOptions: {},
        } as never,
        progress.progress,
        createToken().vscodeToken,
    );

    const request = harness.fake.chatCalls[0]?.request;
    assert.ok(request);
    assert.equal(request.model, 'local:qwen:hash1');
    assert.deepEqual(request.messages, [{ role: 'user', content: 'hi' }]);
    assert.equal(request.tool_choice, 'required');
    assert.equal(request.reasoning_effort, 'none');
    assert.equal(request.tools?.length, 2);
    assert.deepEqual(request.tools?.[0]?.function.parameters, { type: 'object', properties: { q: { type: 'string' } } });
    assert.deepEqual(request.tools?.[1]?.function.parameters, { type: 'object', properties: {} });

    assert.equal(progress.parts.length, 6);
    assert.ok(progress.parts[0] instanceof FakeThinkingPart);
    assert.equal((progress.parts[0] as FakeThinkingPart).value, 'plan ');
    assert.ok(progress.parts[1] instanceof FakeThinkingPart);
    assert.equal((progress.parts[1] as FakeThinkingPart).value, 'more');
    assert.ok(progress.parts[2] instanceof FakeThinkingPart);
    assert.equal((progress.parts[2] as FakeThinkingPart).value, '');
    assert.deepEqual((progress.parts[2] as FakeThinkingPart).metadata, { vscode_reasoning_done: true });
    assert.ok(progress.parts[3] instanceof FakeTextPart);
    assert.equal((progress.parts[3] as FakeTextPart).value, 'Hello');
    assert.ok(progress.parts[4] instanceof FakeToolCallPart);
    assert.equal((progress.parts[4] as FakeToolCallPart).callId, 'call_1');
    assert.equal((progress.parts[4] as FakeToolCallPart).name, 'lookup');
    assert.deepEqual((progress.parts[4] as FakeToolCallPart).input, { q: 'x' });
    assert.ok(progress.parts[5] instanceof FakeDataPart);
    assert.equal((progress.parts[5] as FakeDataPart).mimeType, 'usage');
    assert.deepEqual(
        JSON.parse(Buffer.from((progress.parts[5] as FakeDataPart).data).toString('utf8')),
        {
            prompt_tokens: 12,
            completion_tokens: 5,
            total_tokens: 17,
            prompt_tokens_details: { cached_tokens: 3 },
        },
    );
    assert.match(harness.text(), /Completed local:qwen:hash1/);
    assert.match(harness.text(), /finish=tool_calls/);
});

test('settings override applies when picker effort equals schema default, auto tool mode maps to auto', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    harness.workspace.settings.reasoningEffortOverrides = { 'local:qwen:hash1': 'none' };
    harness.fake.chatImpl = (_request, onEvent) => {
        onEvent({ type: 'text', text: 'ok' });
        onEvent({ type: 'finish', reason: 'stop' });
    };
    const progress = createProgress();
    await harness.provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }] as never,
        {
            tools: [{ name: 'lookup', description: 'Look up' }],
            toolMode: 1,
            modelConfiguration: { reasoningEffort: 'high' },
        } as never,
        progress.progress,
        createToken().vscodeToken,
    );
    const request = harness.fake.chatCalls[0]?.request;
    assert.equal(request?.reasoning_effort, 'none');
    assert.equal(request?.tool_choice, 'auto');
    assert.deepEqual(progress.parts.map(part => part instanceof FakeTextPart ? part.value : part), ['ok']);
});

test('thinking parts are omitted with a one-time warning when the API is unavailable', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    harness.fake.chatImpl = (_request, onEvent) => {
        onEvent({ type: 'reasoning', text: 'hidden thought' });
        onEvent({ type: 'text', text: 'visible answer' });
        onEvent({ type: 'finish', reason: 'stop' });
    };
    for (let i = 0; i < 2; i++) {
        const progress = createProgress();
        await harness.provider.provideLanguageModelChatResponse(
            model,
            [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }] as never,
            { tools: [], toolMode: 1, modelConfiguration: {}, modelOptions: {} } as never,
            progress.progress,
            createToken().vscodeToken,
        );
        assert.ok(progress.parts.length === 1);
        assert.ok(progress.parts[0] instanceof FakeTextPart);
        assert.equal((progress.parts[0] as FakeTextPart).value, 'visible answer');
    }
    const warnings = harness.entries.filter(entry => entry.level === 'warn' && /reasoning/i.test(entry.message));
    assert.equal(warnings.length, 1);
});

test('thinking done marker is emitted before tool calls without text', async () => {
    const harness = createHarness({ thinking: true });
    const [model] = await discover(harness);
    assert.ok(model);
    harness.fake.chatImpl = (_request, onEvent) => {
        onEvent({ type: 'reasoning', text: 'thinking' });
        onEvent({ type: 'toolCall', callId: 'call_1', name: 'ping', input: {} });
        onEvent({ type: 'finish', reason: 'tool_calls' });
    };
    const progress = createProgress();
    await harness.provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }] as never,
        { tools: [{ name: 'ping', description: 'Ping' }], toolMode: 2 } as never,
        progress.progress,
        createToken().vscodeToken,
    );
    assert.equal(progress.parts.length, 3);
    assert.ok(progress.parts[0] instanceof FakeThinkingPart);
    assert.ok(progress.parts[1] instanceof FakeThinkingPart);
    assert.deepEqual((progress.parts[1] as FakeThinkingPart).metadata, { vscode_reasoning_done: true });
    assert.ok(progress.parts[2] instanceof FakeToolCallPart);
});

test('converts image inputs and tool results in the request', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    harness.fake.chatImpl = (_request, onEvent) => {
        onEvent({ type: 'text', text: 'done' });
        onEvent({ type: 'finish', reason: 'stop' });
    };
    const progress = createProgress();
    await harness.provider.provideLanguageModelChatResponse(
        model,
        [
            { role: 1, content: [new FakeTextPart('look')], name: undefined },
            { role: 2, content: [new FakeToolCallPart('call_1', 'tool', { a: 1 })], name: undefined },
            { role: 1, content: [new FakeDataPart(new Uint8Array([1, 2, 3]), 'image/png'), new FakeToolResultPartShim('call_1')], name: undefined },
        ] as never,
        { tools: [], toolMode: 1 } as never,
        progress.progress,
        createToken().vscodeToken,
    );
    const messages = harness.fake.chatCalls[0]?.request.messages;
    assert.ok(messages);
    assert.equal(messages.length, 4);
    assert.deepEqual(messages[1], {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'tool', arguments: '{"a":1}' } }],
    });
    assert.deepEqual(messages[2], { role: 'tool', tool_call_id: 'call_1', content: 'result text' });
    assert.deepEqual(messages[3], {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }],
    });
});

class FakeToolResultPartShim {
    constructor(readonly callId: string, readonly content = [new FakeTextPart('result text')]) {}
}

test('pre-cancelled tokens throw CancellationError before sending', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    const { token, vscodeToken } = createToken();
    token.cancel();
    await assert.rejects(
        harness.provider.provideLanguageModelChatResponse(
            model,
            [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }] as never,
            { tools: [], toolMode: 1 } as never,
            createProgress().progress,
            vscodeToken,
        ),
        (error: unknown) => error instanceof FakeCancellationError,
    );
    assert.equal(harness.fake.chatCalls.length, 0);
});

test('cancellation during streaming rejects with CancellationError', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    const { token, vscodeToken } = createToken();
    const progress = createProgress();
    const originalReport = progress.report;
    const progressWithCancel = {
        report: (part: unknown) => {
            originalReport(part);
            if (part instanceof FakeTextPart) {
                token.cancel();
            }
        },
    } as unknown as vscode.Progress<vscode.LanguageModelResponsePart>;
    let signalAborted = false;
    harness.fake.chatImpl = (_request, onEvent, options) => new Promise<void>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
            signalAborted = true;
            reject(new RequestAbortedError());
        });
        onEvent({ type: 'text', text: 'first' });
    });

    await assert.rejects(
        harness.provider.provideLanguageModelChatResponse(
            model,
            [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }] as never,
            { tools: [], toolMode: 1 } as never,
            progressWithCancel,
            vscodeToken,
        ),
        (error: unknown) => error instanceof FakeCancellationError,
    );
    assert.equal(signalAborted, true);
    assert.equal(progress.parts.length, 1);
    assert.match(harness.text(), /was cancelled/);
});

test('request errors are mapped to actionable messages', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    const base = { tools: [], toolMode: 1 } as never;
    const call = async (error: unknown): Promise<unknown> => {
        harness.fake.chatImpl = () => {
            throw error;
        };
        try {
            await harness.provider.provideLanguageModelChatResponse(
                model,
                [{ role: 1, content: [new FakeTextPart('hi')], name: undefined }] as never,
                base,
                createProgress().progress,
                createToken().vscodeToken,
            );
            return undefined;
        } catch (caught) {
            return caught;
        }
    };

    const timeout = await call(new MagnitudeTimeoutError('http://127.0.0.1:10100', 600_000, 'timeout'));
    assert.ok(timeout instanceof Error);
    assert.match(timeout.message, /did not respond within 600s/);
    assert.match(timeout.message, /inferenceTimeoutMinutes/);

    const connection = await call(new MagnitudeConnectionError('http://127.0.0.1:10100', 'ECONNREFUSED', 'refused'));
    assert.ok(connection instanceof Error);
    assert.match(connection.message, /Cannot reach Magnitude at http:\/\/127\.0\.0\.1:10100 \(ECONNREFUSED\)/);

    const auth = await call(new MagnitudeHttpError(401, '', 'Magnitude returned HTTP 401: nope'));
    assert.ok(auth instanceof FakeLanguageModelError);
    assert.equal(auth.code, 'NoPermissions');
    assert.match(auth.message, /API key/);

    const notFound = await call(new MagnitudeHttpError(404, '', 'Magnitude returned HTTP 404: missing'));
    assert.ok(notFound instanceof FakeLanguageModelError);
    assert.equal(notFound.code, 'NotFound');

    const serverError = await call(new MagnitudeHttpError(500, '', 'Magnitude returned HTTP 500: broke'));
    assert.ok(serverError instanceof Error);
    assert.equal(serverError.message, 'Magnitude returned HTTP 500: broke');

    const generic = await call(new Error('stream broke'));
    assert.ok(generic instanceof Error);
    assert.equal(generic.message, 'stream broke');

    const aborted = await call(new RequestAbortedError());
    assert.ok(aborted instanceof FakeCancellationError);
});

test('empty message list is rejected', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    await assert.rejects(
        harness.provider.provideLanguageModelChatResponse(
            model,
            [] as never,
            { tools: [], toolMode: 1 } as never,
            createProgress().progress,
            createToken().vscodeToken,
        ),
        /no messages/i,
    );
});

test('provideTokenCount uses the server endpoint, caches and adds image cost', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    harness.fake.countImpl = () => 50;

    const message = {
        role: 1,
        content: [new FakeTextPart('Hello'), new FakeDataPart(new Uint8Array([1]), 'image/png')],
        name: undefined,
    };
    const first = await harness.provider.provideTokenCount(
        model,
        message as never,
        createToken().vscodeToken,
    );
    assert.equal(first, 1050);
    assert.equal(harness.fake.countCalls.length, 1);
    assert.equal(harness.fake.countCalls[0]?.modelId, 'local:qwen:hash1');
    assert.deepEqual(harness.fake.countCalls[0]?.messages, [{ role: 'user', content: 'Hello' }]);
    assert.equal((harness.fake.countCalls[0]?.options as { timeoutMs?: number } | undefined)?.timeoutMs, 2000);

    const second = await harness.provider.provideTokenCount(
        model,
        message as never,
        createToken().vscodeToken,
    );
    assert.equal(second, 1050);
    assert.equal(harness.fake.countCalls.length, 1);

    await harness.provider.provideTokenCount(model, 'assistant text' as never, createToken().vscodeToken);
    assert.equal(harness.fake.countCalls.length, 2);
    assert.deepEqual(harness.fake.countCalls[1]?.messages, [{ role: 'user', content: 'assistant text' }]);

    await harness.provider.provideTokenCount(model, { role: 2, content: [new FakeTextPart('reply')], name: undefined } as never, createToken().vscodeToken);
    assert.equal(harness.fake.countCalls.length, 3);
    assert.deepEqual(harness.fake.countCalls[2]?.messages, [{ role: 'assistant', content: 'reply' }]);
});

test('provideTokenCount falls back to estimation and backs off after failure', async () => {
    const harness = createHarness();
    const [model] = await discover(harness);
    assert.ok(model);
    assert.equal(await harness.provider.provideTokenCount(model, '', createToken().vscodeToken), 0);
    assert.equal(
        await harness.provider.provideTokenCount(
            model,
            { role: 1, content: [new FakeDataPart(new Uint8Array([1]), 'image/png')], name: undefined } as never,
            createToken().vscodeToken,
        ),
        1000,
    );
    assert.equal(harness.fake.countCalls.length, 0);

    harness.fake.countImpl = () => undefined;
    const estimate = await harness.provider.provideTokenCount(model, 'hello world', createToken().vscodeToken);
    assert.equal(estimate, 3);
    assert.equal(harness.fake.countCalls.length, 1);

    // Remote counting is cooling down, so this call must not hit the fake client.
    const second = await harness.provider.provideTokenCount(model, 'another text', createToken().vscodeToken);
    assert.equal(second, 3);
    assert.equal(harness.fake.countCalls.length, 1);
});

test('refresh fires the model change event; dispose stops retries', async () => {
    const harness = createHarness({ retryDelayMs: 10 });
    let fired = 0;
    harness.provider.onDidChangeLanguageModelChatInformation(() => {
        fired++;
    });
    harness.provider.refresh();
    assert.equal(fired, 1);
    assert.match(harness.text(), /Refreshing Magnitude models/);

    harness.fake.modelsError = new MagnitudeConnectionError('http://127.0.0.1:10100', 'ECONNREFUSED', 'refused');
    await harness.provider.provideLanguageModelChatInformation({ silent: true } as never, createToken().vscodeToken);
    harness.provider.dispose();
    const before = fired;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(fired, before);
});

test('getStatus reports health, models and failures', async () => {
    const harness = createHarness();
    const status = await harness.provider.getStatus();
    assert.equal(status.reachable, true);
    assert.equal(status.error, undefined);
    assert.equal(status.version, '0.3.28');
    assert.equal(status.models?.length, 2);
    assert.ok(status.lines.some(line => line.includes('Magnitude URL: http://127.0.0.1:10100')));
    assert.ok(status.lines.some(line => line.includes('Health: OK (version 0.3.28)')));
    assert.ok(status.lines.some(line => line.includes('Models: 2 available')));
    assert.ok(status.lines.some(line => line.includes('Qwen 35B [local:qwen:hash1]')));
    assert.equal(harness.fake.healthCalls, 1);

    harness.fake.healthError = new MagnitudeConnectionError('http://127.0.0.1:10100', 'ECONNREFUSED', 'refused');
    harness.fake.modelsError = new MagnitudeConnectionError('http://127.0.0.1:10100', 'ECONNREFUSED', 'refused');
    const failed = await harness.provider.getStatus();
    assert.equal(failed.reachable, false);
    assert.match(failed.error ?? '', /Cannot reach Magnitude/);
    assert.ok(failed.lines.some(line => line.includes('Health: unavailable')));
    assert.ok(failed.lines.some(line => line.includes('Models: unavailable')));
});
