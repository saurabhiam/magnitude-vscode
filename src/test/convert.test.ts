import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    convertMessages,
    convertTools,
    countImagesInMessage,
    flattenForTokenCount,
} from '../core/convert';

class FakeTextPart {
    constructor(public value: string, public audience?: number[]) {}
}

class FakeDataPart {
    constructor(public data: Uint8Array, public mimeType: string, public audience?: number[]) {}
}

class FakeToolCallPart {
    constructor(public callId: string, public name: string, public input: unknown) {}
}

class FakeToolResultPart {
    constructor(public callId: string, public content: unknown[], public isError?: boolean) {}
}

class FakeThinkingPart {
    constructor(public value: string | string[], public id?: string, public metadata?: Record<string, unknown>) {}
}

const user = (content: unknown[]) => ({ role: 1, content, name: undefined });
const assistant = (content: unknown[]) => ({ role: 2, content, name: undefined });
const system = (content: unknown[]) => ({ role: 3, content, name: undefined });

test('converts user, assistant and system text parts', () => {
    const messages = convertMessages([
        system([new FakeTextPart('You are helpful.')]),
        user([new FakeTextPart('Hello '), new FakeTextPart('world')]),
        assistant([new FakeTextPart('Hi')]),
    ]);
    assert.deepEqual(messages, [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hello world' },
        { role: 'assistant', content: 'Hi' },
    ]);
});

test('converts user string content defensively', () => {
    const messages = convertMessages([{ role: 1, content: 'plain string', name: undefined }]);
    assert.deepEqual(messages, [{ role: 'user', content: 'plain string' }]);
});

test('skips empty messages', () => {
    const messages = convertMessages([
        user([]),
        assistant([new FakeThinkingPart('hidden reasoning', 'r1')]),
        system([]),
    ]);
    assert.deepEqual(messages, []);
});

test('converts assistant tool calls with JSON-stringified input', () => {
    const messages = convertMessages([
        user([new FakeTextPart('Check weather')]),
        assistant([new FakeToolCallPart('call_1', 'get_weather', { city: 'Paris' })]),
    ]);
    assert.deepEqual(messages, [
        { role: 'user', content: 'Check weather' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [{
                id: 'call_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
            }],
        },
    ]);
});

test('converts assistant text plus tool call', () => {
    const messages = convertMessages([
        assistant([new FakeTextPart('Let me check. '), new FakeToolCallPart('call_1', 'lookup', {})]),
    ]);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.role, 'assistant');
    assert.equal(messages[0]?.content, 'Let me check. ');
    assert.equal(messages[0]?.tool_calls?.length, 1);
});

test('converts tool results into role tool messages and moves images into a user message', () => {
    const png = new Uint8Array([1, 2, 3]);
    const messages = convertMessages([
        assistant([new FakeToolCallPart('call_1', 'screenshot', {})]),
        user([
            new FakeToolResultPart('call_1', [
                new FakeTextPart('Captured'),
                new FakeDataPart(png, 'image/png'),
            ]),
            new FakeTextPart('What is in the image?'),
        ]),
    ]);
    assert.equal(messages.length, 4);
    assert.deepEqual(messages[0], {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'screenshot', arguments: '{}' } }],
    });
    assert.deepEqual(messages[1], { role: 'tool', tool_call_id: 'call_1', content: 'Captured' });
    assert.deepEqual(messages[2], {
        role: 'user',
        content: [
            { type: 'text', text: 'Images returned by the tool call above:' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
    });
    assert.deepEqual(messages[3], { role: 'user', content: 'What is in the image?' });
});

test('converts user images into content arrays with data URLs and preserves order', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff]);
    const messages = convertMessages([
        user([
            new FakeTextPart('Before '),
            new FakeDataPart(jpeg, 'image/jpeg; charset=binary'),
            new FakeTextPart(' after'),
        ]),
    ]);
    assert.deepEqual(messages, [{
        role: 'user',
        content: [
            { type: 'text', text: 'Before ' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/' } },
            { type: 'text', text: ' after' },
        ],
    }]);
});

test('includes textual data parts and ignores internal data parts', () => {
    const messages = convertMessages([
        user([
            new FakeTextPart('A '),
            new FakeDataPart(Buffer.from('B'), 'text/plain'),
            new FakeDataPart(Buffer.from('{"ignored":true}'), 'usage'),
            new FakeTextPart(' C'),
        ]),
    ]);
    assert.deepEqual(messages, [{ role: 'user', content: 'A B C' }]);
});

test('ignores thinking parts in user messages', () => {
    const messages = convertMessages([
        user([
            new FakeThinkingPart(['old ', 'thought'], 'r1', { encrypted_content: 'x' }),
            new FakeTextPart('Question'),
        ]),
    ]);
    assert.deepEqual(messages, [{ role: 'user', content: 'Question' }]);
});

test('converts tool result prompt-tsx style values and non-text items', () => {
    const messages = convertMessages([
        user([new FakeToolResultPart('call_1', [
            { value: { structured: true } },
            { value: 'ignored-by-prompt-tsx-rule', other: 1 },
            'raw string',
            42,
        ])]),
    ]);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.role, 'tool');
    assert.match(String(messages[0]?.content), /\{"structured":true\}/);
    assert.match(String(messages[0]?.content), /"structured":true/);
    assert.match(String(messages[0]?.content), /"raw string"|raw string/);
});

test('convertTools sanitizes missing schemas and skips nameless tools', () => {
    const tools = convertTools([
        { name: 'no_schema', description: 'No input' },
        { name: 'empty_schema', description: 'Empty', inputSchema: {} },
        { name: 'typed', description: 'Typed', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } },
        { name: 'object_without_properties', description: 'Object', inputSchema: { type: 'object' } },
        { name: '', description: 'skip' },
    ] as never);
    assert.deepEqual(tools, [
        { type: 'function', function: { name: 'no_schema', description: 'No input', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'empty_schema', description: 'Empty', parameters: { type: 'object', properties: {} } } },
        {
            type: 'function',
            function: {
                name: 'typed',
                description: 'Typed',
                parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
            },
        },
        { type: 'function', function: { name: 'object_without_properties', description: 'Object', parameters: { type: 'object', properties: {} } } },
    ]);
    assert.equal(convertTools([]), undefined);
    assert.equal(convertTools(undefined), undefined);
});

test('flattenForTokenCount collects text, tool calls and tool results but not thinking or images', () => {
    const thought = new FakeThinkingPart('secret reasoning', 'r1');
    const image = new FakeDataPart(new Uint8Array([1, 2]), 'image/png');
    const message = user([
        thought,
        new FakeTextPart('Hello'),
        image,
        new FakeToolResultPart('call_9', [new FakeTextPart('tool output'), image]),
    ]);
    const flat = flattenForTokenCount(message);
    assert.match(flat, /Hello/);
    assert.match(flat, /tool output/);
    assert.doesNotMatch(flat, /secret reasoning/);
    assert.equal(flattenForTokenCount('plain string'), 'plain string');
    assert.equal(flattenForTokenCount({ role: 1, content: 'string content' } as never), 'string content');
    assert.equal(flattenForTokenCount({ role: 1, content: [new FakeToolCallPart('c1', 'do_thing', { a: 1 })] }), 'do_thing\n{"a":1}');
    assert.equal(flattenForTokenCount({ role: 1, content: [] }), '');
});

test('countImagesInMessage counts top-level and tool-result images only', () => {
    const png = () => new FakeDataPart(new Uint8Array([1]), 'image/png');
    const message = user([
        png(),
        new FakeDataPart(new Uint8Array([1]), 'text/plain'),
        new FakeToolResultPart('c1', [png(), png()]),
    ]);
    assert.equal(countImagesInMessage(message), 3);
    assert.equal(countImagesInMessage('text'), 0);
    assert.equal(countImagesInMessage({ role: 1, content: 'text' } as never), 0);
});
