import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    ChatStreamProcessor,
    normalizeUsage,
    parseToolArguments,
    type StreamEvent,
} from '../core/stream';
import type { MagnitudeStreamChunk } from '../core/types';

function collect(processor: ChatStreamProcessor, chunks: MagnitudeStreamChunk[]): StreamEvent[] {
    const events: StreamEvent[] = [];
    for (const chunk of chunks) {
        events.push(...processor.process(chunk));
    }
    events.push(...processor.finish());
    return events;
}

test('emits reasoning before text and both in order', () => {
    const events = collect(new ChatStreamProcessor(), [
        { choices: [{ delta: { role: 'assistant', content: null } }] },
        { choices: [{ delta: { reasoning_content: 'Think ' } }] },
        { choices: [{ delta: { reasoning_content: 'more.' } }] },
        { choices: [{ delta: { content: 'Hello' } }] },
        { choices: [{ delta: { content: ' world' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    assert.deepEqual(events, [
        { type: 'reasoning', text: 'Think ' },
        { type: 'reasoning', text: 'more.' },
        { type: 'text', text: 'Hello' },
        { type: 'text', text: ' world' },
        { type: 'finish', reason: 'stop' },
    ]);
});

test('supports reasoning alias field and content array parts', () => {
    const events = collect(new ChatStreamProcessor(), [
        { choices: [{ delta: { reasoning: 'alt reasoning' } }] },
        { choices: [{ delta: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] },
    ]);
    assert.deepEqual(events, [
        { type: 'reasoning', text: 'alt reasoning' },
        { type: 'text', text: 'ab' },
        { type: 'finish', reason: undefined },
    ]);
});

test('prefers reasoning_content when both reasoning fields are present', () => {
    const events = collect(new ChatStreamProcessor(), [
        { choices: [{ delta: { reasoning_content: 'one', reasoning: 'other' } }] },
    ]);
    assert.deepEqual(events[0], { type: 'reasoning', text: 'one' });
});

test('accumulates streamed tool calls and emits them once at finish', () => {
    const events = collect(new ChatStreamProcessor(), [
        {
            choices: [{
                delta: {
                    tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'get_weather' } }],
                },
            }],
        },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Paris"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
    ]);
    assert.deepEqual(events, [
        { type: 'toolCall', callId: 'call_abc', name: 'get_weather', input: { city: 'Paris' } },
        { type: 'finish', reason: 'tool_calls' },
        { type: 'usage', usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13 } },
    ]);
});

test('handles multiple parallel tool calls ordered by index', () => {
    const events = collect(new ChatStreamProcessor(), [
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_2', function: { name: 'second' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'first' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"b":2}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const calls = events.filter(event => event.type === 'toolCall');
    assert.deepEqual(calls, [
        { type: 'toolCall', callId: 'call_1', name: 'first', input: { a: 1 } },
        { type: 'toolCall', callId: 'call_2', name: 'second', input: { b: 2 } },
    ]);
});

test('tool calls are emitted before finish marker at end of stream even without finish_reason', () => {
    const events = collect(new ChatStreamProcessor(), [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ping', arguments: '{}' } }] } }] },
    ]);
    assert.deepEqual(events, [
        { type: 'toolCall', callId: 'call_1', name: 'ping', input: {} },
        { type: 'finish', reason: undefined },
    ]);
});

test('malformed tool arguments fall back to empty object and empty arguments are allowed', () => {
    const events = collect(new ChatStreamProcessor(), [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'broken', arguments: '{"a":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'empty' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    assert.deepEqual(events.filter(e => e.type === 'toolCall'), [
        { type: 'toolCall', callId: 'c1', name: 'broken', input: {} },
        { type: 'toolCall', callId: 'c2', name: 'empty', input: {} },
    ]);
});

test('synthesizes tool call IDs and replaces them when the server supplies one later', () => {
    const processor = new ChatStreamProcessor({ syntheticIdPrefix: 'test_call' });
    const events = collect(processor, [
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'lookup' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'real_id', function: { arguments: '{}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    assert.deepEqual(events[0], { type: 'toolCall', callId: 'real_id', name: 'lookup', input: {} });

    const noId = collect(new ChatStreamProcessor({ syntheticIdPrefix: 'test_call' }), [
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'a' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'b' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    assert.deepEqual(noId.filter(e => e.type === 'toolCall'), [
        { type: 'toolCall', callId: 'test_call_1', name: 'a', input: {} },
        { type: 'toolCall', callId: 'test_call_2', name: 'b', input: {} },
    ]);
});

test('non-streaming message fallback converts multiple tool calls without index', () => {
    const events = collect(new ChatStreamProcessor(), [
        {
            choices: [{
                message: {
                    role: 'assistant',
                    content: 'Checking',
                    reasoning_content: 'plan',
                    tool_calls: [
                        { id: 'call_1', type: 'function', function: { name: 'one', arguments: '{"x":1}' } },
                        { id: 'call_2', type: 'function', function: { name: 'two', arguments: '{"y":2}' } },
                    ],
                },
                finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
        },
    ]);
    assert.deepEqual(events, [
        { type: 'reasoning', text: 'plan' },
        { type: 'text', text: 'Checking' },
        { type: 'toolCall', callId: 'call_1', name: 'one', input: { x: 1 } },
        { type: 'toolCall', callId: 'call_2', name: 'two', input: { y: 2 } },
        { type: 'finish', reason: 'tool_calls' },
        { type: 'usage', usage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 } },
    ]);
});

test('finish is emitted only once', () => {
    const processor = new ChatStreamProcessor();
    const events: StreamEvent[] = [];
    events.push(...processor.process({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }));
    events.push(...processor.process({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    events.push(...processor.finish());
    assert.deepEqual(events, [
        { type: 'text', text: 'x' },
        { type: 'finish', reason: 'stop' },
        { type: 'usage', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
    ]);
});

test('normalizeUsage handles cached tokens and partial fields', () => {
    assert.equal(normalizeUsage(null), undefined);
    assert.equal(normalizeUsage({}), undefined);
    assert.equal(normalizeUsage({ prompt_tokens: 'x' as unknown as number }), undefined);
    assert.deepEqual(normalizeUsage({
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 80 },
    }), { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 80 });
    assert.deepEqual(normalizeUsage({ prompt_tokens: 4 }), { promptTokens: 4, completionTokens: 0, totalTokens: 4 });
    assert.deepEqual(normalizeUsage({ total_tokens: 9 }), { promptTokens: 0, completionTokens: 0, totalTokens: 9 });
});

test('parseToolArguments rejects arrays and primitives', () => {
    assert.deepEqual(parseToolArguments(''), {});
    assert.deepEqual(parseToolArguments('   '), {});
    assert.deepEqual(parseToolArguments('[1,2]'), {});
    assert.deepEqual(parseToolArguments('"text"'), {});
    assert.deepEqual(parseToolArguments('42'), {});
    assert.deepEqual(parseToolArguments('{"a":{"b":[1]}}'), { a: { b: [1] } });
});
