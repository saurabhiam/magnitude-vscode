import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    buildModelTooltip,
    buildReasoningEffortSchemaProperty,
    descriptorFromMagnitude,
    descriptorFromVscodeInfo,
    formatTokenCount,
    reasoningEffortDescription,
    reasoningEffortLabel,
    resolveReasoningEffort,
    toVscodeModelInformation,
} from '../core/models';
import type { MagnitudeModel } from '../core/types';

const gemma: MagnitudeModel = {
    id: 'hf:google/gemma-4-26b.gguf',
    object: 'model',
    owned_by: 'huggingface-cache',
    name: 'gemma 4 26B',
    description: 'Gemma 4 26B local model',
    context_length: 262144,
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    supported_parameters: ['max_tokens', 'tools', 'tool_choice', 'reasoning', 'reasoning_effort'],
    reasoning: {
        supported_efforts: ['none', 'high'],
        default_effort: 'high',
        default_enabled: true,
        mandatory: false,
    },
    top_provider: { context_length: 262144, max_completion_tokens: 32768 },
};

test('descriptorFromMagnitude maps context, capabilities and reasoning', () => {
    const descriptor = descriptorFromMagnitude(gemma);
    assert.equal(descriptor.id, gemma.id);
    assert.equal(descriptor.name, 'gemma 4 26B');
    assert.equal(descriptor.family, 'gemma-4-26b');
    assert.equal(descriptor.sourceLabel, 'Hugging Face');
    assert.equal(descriptor.contextWindow, 262144);
    assert.equal(descriptor.maxOutputTokens, 32768);
    assert.equal(descriptor.maxInputTokens, 262144 - 32768);
    assert.equal(descriptor.supportsTools, true);
    assert.equal(descriptor.supportsImages, true);
    assert.equal(descriptor.supportsReasoningEffortParam, true);
    assert.deepEqual(descriptor.reasoning, {
        efforts: ['none', 'high'],
        defaultEffort: 'high',
        mandatory: false,
    });
});

test('descriptorFromMagnitude applies defaults when metadata is missing', () => {
    const descriptor = descriptorFromMagnitude({ id: 'local:model:x' });
    assert.equal(descriptor.name, 'local:model:x');
    assert.equal(descriptor.contextWindow, 32_768);
    assert.equal(descriptor.maxOutputTokens, 8_192);
    assert.equal(descriptor.maxInputTokens, 24_576);
    assert.equal(descriptor.supportsTools, true);
    assert.equal(descriptor.supportsImages, false);
    assert.equal(descriptor.supportsReasoningEffortParam, false);
    assert.equal(descriptor.reasoning, undefined);
    assert.equal(descriptor.sourceLabel, 'Magnitude');
});

test('descriptorFromMagnitude respects supported_parameters and architecture', () => {
    const noTools: MagnitudeModel = {
        id: 'm1',
        owned_by: 'ollama',
        architecture: { input_modalities: ['TEXT'] },
        supported_parameters: ['max_tokens'],
        top_provider: { max_completion_tokens: 100_000 },
        context_length: 4_000,
    };
    const descriptor = descriptorFromMagnitude(noTools);
    assert.equal(descriptor.supportsTools, false);
    assert.equal(descriptor.supportsImages, false);
    assert.equal(descriptor.supportsReasoningEffortParam, false);
    assert.equal(descriptor.contextWindow, 4_000);
    assert.equal(descriptor.maxOutputTokens, 4_000);
    assert.equal(descriptor.maxInputTokens, 1);
    assert.equal(descriptor.sourceLabel, 'Ollama');
});

test('derives reasoning defaults from default_enabled, default_effort and mandatory', () => {
    const disabled = descriptorFromMagnitude({
        id: 'm',
        reasoning: { supported_efforts: ['none', 'low'], default_enabled: false, default_effort: 'low' },
    });
    assert.equal(disabled.reasoning?.defaultEffort, 'none');

    const mandatory = descriptorFromMagnitude({
        id: 'm',
        reasoning: { supported_efforts: ['none', 'high'], mandatory: true, default_effort: 'high' },
    });
    assert.deepEqual(mandatory.reasoning?.efforts, ['high']);
    assert.equal(mandatory.reasoning?.mandatory, true);
    assert.equal(mandatory.reasoning?.defaultEffort, 'high');

    const fallback = descriptorFromMagnitude({
        id: 'm',
        reasoning: { supported_efforts: ['low', 'xhigh'] },
    });
    assert.equal(fallback.reasoning?.defaultEffort, 'low');

    const unknownDefault = descriptorFromMagnitude({
        id: 'm',
        reasoning: { supported_efforts: ['low', 'medium'], default_effort: 'extreme' },
    });
    assert.equal(unknownDefault.reasoning?.defaultEffort, 'medium');

    assert.equal(descriptorFromMagnitude({ id: 'm', reasoning: { supported_efforts: [] } }).reasoning, undefined);
    assert.equal(descriptorFromMagnitude({ id: 'm', reasoning: { supported_efforts: ['high'], mandatory: false, default_enabled: false } }).reasoning?.defaultEffort, undefined);
});

test('builds reasoning effort schema property with labels and descriptions', () => {
    const property = buildReasoningEffortSchemaProperty(['none', 'low', 'high', 'xhigh'], 'high');
    assert.equal(property.type, 'string');
    assert.equal(property.title, 'Effort Level');
    assert.equal(property.group, 'navigation');
    assert.deepEqual(property.enum, ['none', 'low', 'high', 'xhigh']);
    assert.deepEqual(property.enumItemLabels, ['None', 'Low', 'High', 'Extra High']);
    assert.deepEqual(property.enumDescriptions, [
        'No reasoning applied',
        'Faster responses with less reasoning',
        'Greater reasoning depth but slower',
        'Highest reasoning depth but slowest',
    ]);
    assert.equal(property.default, 'high');
    assert.equal(buildReasoningEffortSchemaProperty(['low'], 'missing').default, undefined);
    assert.equal(reasoningEffortLabel('weird'), 'Weird');
    assert.equal(reasoningEffortDescription('weird'), 'weird');
    assert.equal(reasoningEffortDescription('medium'), 'Balanced reasoning and speed');
});

test('toVscodeModelInformation exposes fields VS Code consumes', () => {
    const descriptor = descriptorFromMagnitude(gemma);
    const info = toVscodeModelInformation(descriptor, { detail: 'Ollama' });
    assert.equal(info.id, gemma.id);
    assert.equal(info.name, 'gemma 4 26B');
    assert.equal(info.family, 'gemma-4-26b');
    assert.equal(info.version, '1.0.0');
    assert.equal(info.detail, 'Ollama');
    assert.equal(info.maxInputTokens, 262144 - 32768);
    assert.equal(info.maxOutputTokens, 32768);
    assert.equal(info.maxContextWindowTokens, 262144);
    assert.equal(info.isBYOK, true);
    assert.equal(info.isUserSelectable, true);
    assert.deepEqual(info.capabilities, { imageInput: true, toolCalling: true });
    assert.equal(info.configurationSchema?.properties.reasoningEffort instanceof Object, true);
    assert.equal((info.configurationSchema?.properties.reasoningEffort as { default?: string }).default, 'high');
    assert.match(info.tooltip, /gemma 4 26B/);
    assert.match(info.tooltip, /Gemma 4 26B local model/);
    assert.match(info.tooltip, /256K context/);
    assert.match(info.tooltip, /Hugging Face/);
    assert.match(info.tooltip, /Model ID: hf:google\/gemma-4-26b\.gguf/);
    assert.deepEqual(info.capabilities, { imageInput: true, toolCalling: true });
});

test('models without reasoning have no configurationSchema', () => {
    const descriptor = descriptorFromMagnitude({ id: 'm', name: 'Model' });
    const info = toVscodeModelInformation(descriptor);
    assert.equal(info.configurationSchema, undefined);
    assert.equal(info.detail, undefined);
    assert.equal(buildModelTooltip(descriptor).includes('reasoning:'), false);
});

test('resolveReasoningEffort honors explicit choice, defaults and overrides', () => {
    const descriptor = descriptorFromMagnitude(gemma);
    // Explicit non-default picker choice wins over settings override.
    assert.equal(resolveReasoningEffort(descriptor, 'none', { [descriptor.id]: 'high' }), 'none');
    // Picker value equal to the schema default lets the override apply.
    assert.equal(resolveReasoningEffort(descriptor, 'high', { [descriptor.id]: 'none' }), 'none');
    // Override by display name.
    assert.equal(resolveReasoningEffort(descriptor, undefined, { 'gemma 4 26B': 'none' }, 'gemma 4 26B'), 'none');
    // Explicit without override.
    assert.equal(resolveReasoningEffort(descriptor, 'high', undefined), 'high');
    // Unsupported values are ignored so the server picks its default.
    assert.equal(resolveReasoningEffort(descriptor, 'medium', undefined), undefined);
    assert.equal(resolveReasoningEffort(descriptor, undefined, { [descriptor.id]: 'medium' }), undefined);
    // No request -> undefined.
    assert.equal(resolveReasoningEffort(descriptor, undefined, undefined), undefined);
    assert.equal(resolveReasoningEffort(descriptor, '  ', undefined), undefined);
});

test('resolveReasoningEffort falls back to supportsReasoningEffortParam without metadata', () => {
    const descriptor = descriptorFromMagnitude({
        id: 'm2',
        supported_parameters: ['reasoning_effort'],
    });
    assert.equal(resolveReasoningEffort(descriptor, 'high', undefined), 'high');
    assert.equal(resolveReasoningEffort(descriptor, undefined, { m2: 'low' }), 'low');
    const unsupported = descriptorFromMagnitude({ id: 'm3', supported_parameters: [] });
    assert.equal(resolveReasoningEffort(unsupported, 'high', undefined), undefined);
});

test('descriptorFromVscodeInfo reconstructs minimal metadata', () => {
    const descriptor = descriptorFromVscodeInfo({
        id: 'model-id',
        name: 'My Model',
        family: 'custom',
        maxInputTokens: 1000,
        maxOutputTokens: 200,
        capabilities: { imageInput: true, toolCalling: true },
    });
    assert.equal(descriptor.id, 'model-id');
    assert.equal(descriptor.maxInputTokens, 1000);
    assert.equal(descriptor.maxOutputTokens, 200);
    assert.equal(descriptor.contextWindow, 1200);
    assert.equal(descriptor.supportsTools, true);
    assert.equal(descriptor.supportsImages, true);
    assert.equal(descriptor.supportsReasoningEffortParam, false);
    assert.equal(descriptor.reasoning, undefined);
});

test('formatTokenCount produces compact values', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(512), '512');
    assert.equal(formatTokenCount(1024), '1K');
    assert.equal(formatTokenCount(262144), '256K');
    assert.equal(formatTokenCount(1048576), '1M');
    assert.equal(formatTokenCount(1572864), '1.5M');
});
