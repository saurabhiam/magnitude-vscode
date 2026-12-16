import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { SseParser } from '../core/sse';

test('SSE parser dispatches events on blank lines with LF', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('data: {"a":1}\n\ndata: {"a":2}\n\n'), ['{"a":1}', '{"a":2}']);
});

test('SSE parser handles CRLF and a split CRLF across chunks', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('data: first\r'), []);
    assert.deepEqual(parser.push('\n\r\ndata: second\r\n\r\n'), ['first', 'second']);
});

test('SSE parser joins multi-line data and ignores comments and event fields', () => {
    const parser = new SseParser();
    const input = ': keepalive\n\nevent: message\nid: 7\ndata: line1\ndata: line2\n\n';
    assert.deepEqual(parser.push(input), ['line1\nline2']);
});

test('SSE parser strips a single leading space from data values', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('data:no-space\n\ndata:  two-spaces\n\n'), ['no-space', ' two-spaces']);
});

test('SSE parser passes through [DONE] payloads and finish flushes without trailing blank line', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('data: {"x":1}\n\ndata: [DONE]\n\n'), ['{"x":1}', '[DONE]']);

    const second = new SseParser();
    assert.deepEqual(second.push('data: trailing'), []);
    assert.deepEqual(second.finish(), ['trailing']);
});

test('SSE parser handles CR-only line endings', () => {
    const parser = new SseParser();
    // A trailing CR is held in case the next chunk starts an LF pair, so the
    // final event dispatches on finish.
    assert.deepEqual(parser.push('data: one\r\rdata: two\r\r'), ['one']);
    assert.deepEqual(parser.finish(), ['two']);
});
