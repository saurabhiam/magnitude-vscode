import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
    MagnitudeClient,
    describeHttpError,
    extractErrorMessage,
} from '../core/client';
import type { StreamEvent } from '../core/stream';
import {
    MagnitudeConnectionError,
    MagnitudeHttpError,
    MagnitudeTimeoutError,
    RequestAbortedError,
    isAbortLike,
} from '../core/errors';

interface RecordedRequest {
    method: string | undefined;
    url: string | undefined;
    headers: http.IncomingHttpHeaders;
    body: string;
}

interface TestContext {
    url: string;
    requests: RecordedRequest[];
}

async function withServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>,
    fn: (context: TestContext) => Promise<void>,
): Promise<void> {
    const requests: RecordedRequest[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk as Buffer));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            Promise.resolve(handler(req, res, body)).catch(error => {
                if (!res.destroyed) {
                    res.destroy(error);
                }
            });
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
        await fn({ url: `http://127.0.0.1:${port}`, requests });
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

async function unusedPortUrl(): Promise<string> {
    const server = http.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>(resolve => server.close(() => resolve()));
    return `http://127.0.0.1:${port}`;
}

function clientFor(baseUrl: string, extra?: { apiKey?: string; headers?: Record<string, string> }): MagnitudeClient {
    return new MagnitudeClient({
        baseUrl,
        apiKey: extra?.apiKey ?? '',
        headers: extra?.headers ?? {},
    });
}

test('extractErrorMessage and describeHttpError handle common shapes', () => {
    assert.equal(extractErrorMessage({ error: 'plain' }), 'plain');
    assert.equal(extractErrorMessage({ error: { message: 'nested' } }), 'nested');
    assert.equal(extractErrorMessage({ error: { code: 'E_CODE' } }), 'E_CODE');
    assert.equal(extractErrorMessage({ message: 'top' }), 'top');
    assert.equal(extractErrorMessage({ detail: 'detail' }), 'detail');
    assert.equal(extractErrorMessage({}), undefined);
    assert.equal(describeHttpError(500, '{"error":{"message":" exploded "}}'), 'Magnitude returned HTTP 500: exploded');
    assert.equal(describeHttpError(500, 'not json'), 'Magnitude returned HTTP 500: not json');
    assert.equal(describeHttpError(500, ''), 'Magnitude returned HTTP 500.');
});

test('listModels sends auth and custom headers and filters invalid entries', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            object: 'list',
            data: [
                {
                    id: 'local:model:1',
                    name: 'Model One',
                    context_length: 8192,
                    architecture: { input_modalities: ['text', 'image'] },
                    supported_parameters: ['tools'],
                    reasoning: { supported_efforts: ['low', 'high'], default_effort: 'high' },
                },
                { name: 'missing id' },
                { id: '   ' },
                null,
                { id: 'local:model:2' },
            ],
        }));
    }, async ({ url, requests }) => {
        const client = clientFor(url, { apiKey: 'secret-key', headers: { 'X-Custom': 'yes' } });
        const models = await client.listModels();
        assert.deepEqual(models.map(model => model.id), ['local:model:1', 'local:model:2']);
        assert.equal(requests.length, 1);
        assert.equal(requests[0]?.method, 'GET');
        assert.equal(requests[0]?.url, '/inference/v1/models');
        assert.equal(requests[0]?.headers.authorization, 'Bearer secret-key');
        assert.equal(requests[0]?.headers['x-custom'], 'yes');
    });
});

test('listModels reports HTTP errors and malformed responses', async () => {
    await withServer((req, res) => {
        if (req.url === '/inference/v1/models') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'internal boom' } }));
        }
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).listModels(), (error: unknown) => {
            assert.ok(error instanceof MagnitudeHttpError);
            assert.equal(error.status, 500);
            assert.equal(error.message, 'Magnitude returned HTTP 500: internal boom');
            return true;
        });
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('not json');
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).listModels(), /invalid model list/);
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: 'wrong' }));
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).listModels(), /unexpected model list/);
    });
});

test('getHealth reads the health endpoint', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ service: 'magnitude', version: '0.3.28', state: { loaded: [] } }));
    }, async ({ url, requests }) => {
        const health = await clientFor(url).getHealth();
        assert.equal(health.version, '0.3.28');
        assert.equal(requests[0]?.url, '/health');
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{broken');
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).getHealth(), /invalid health response/);
    });
});

test('listModels times out when no headers arrive', async () => {
    await withServer(() => {
        // Never respond.
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).listModels({ timeoutMs: 60 }), (error: unknown) => {
            assert.ok(error instanceof MagnitudeTimeoutError);
            assert.equal(error.timeoutMs, 60);
            assert.equal(error.baseUrl, url);
            assert.match(error.message, /within 1s/);
            return true;
        });
    });
});

test('connection failures are reported with the resolved error code', async () => {
    const url = await unusedPortUrl();
    await assert.rejects(clientFor(url).listModels(), (error: unknown) => {
        assert.ok(error instanceof MagnitudeConnectionError);
        assert.equal(error.baseUrl, url);
        assert.equal(error.code, 'ECONNREFUSED');
        assert.match(error.message, /Cannot reach Magnitude/);
        return true;
    });
});

test('countTokens uses the Anthropic endpoint and returns undefined on failures', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 42 }));
    }, async ({ url, requests }) => {
        const client = clientFor(url, { apiKey: 'key-123', headers: { 'X-Test': '1' } });
        const count = await client.countTokens('model-x', [{ role: 'user', content: 'Hello world' }]);
        assert.equal(count, 42);
        const request = requests[0];
        assert.equal(request?.method, 'POST');
        assert.equal(request?.url, '/inference/anthropic/v1/messages/count_tokens');
        assert.equal(request?.headers['x-api-key'], 'key-123');
        assert.equal(request?.headers['anthropic-version'], '2023-06-01');
        assert.equal(request?.headers['content-type'], 'application/json');
        assert.equal(request?.headers['x-test'], '1');
        assert.deepEqual(JSON.parse(request?.body ?? '{}'), {
            model: 'model-x',
            messages: [{ role: 'user', content: 'Hello world' }],
        });
        assert.equal(await client.countTokens('model-x', []), 0);
    });

    await withServer((req, res) => {
        if (req.url?.includes('count_tokens')) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end('{"error":"no"}');
        } else if (req.url === '/bad-json') {
            res.writeHead(200);
            res.end('{oops');
        }
    }, async ({ url }) => {
        const client = clientFor(url);
        assert.equal(await client.countTokens('m', [{ role: 'user', content: 'x' }]), undefined);
    });

    const closedUrl = await unusedPortUrl();
    assert.equal(await clientFor(closedUrl).countTokens('m', [{ role: 'user', content: 'x' }]), undefined);
});

test('countTokens returns undefined for invalid response fields', async () => {
    for (const body of ['{oops', '{}', '{"input_tokens":"12"}', '{"input_tokens":null}', '[]']) {
        await withServer((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(body);
        }, async ({ url }) => {
            assert.equal(await clientFor(url).countTokens('m', [{ role: 'user', content: 'x' }]), undefined);
        });
    }
});

test('countTokens honors an explicit Authorization header over x-api-key', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 1 }));
    }, async ({ url, requests }) => {
        const client = clientFor(url, { apiKey: 'ignored', headers: { Authorization: 'Bearer custom' } });
        assert.equal(await client.countTokens('m', [{ role: 'user', content: 'x' }]), 1);
        assert.equal(requests[0]?.headers.authorization, 'Bearer custom');
        assert.equal(requests[0]?.headers['x-api-key'], undefined);
    });
});

test('streamChatCompletion parses SSE deltas across chunk boundaries', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"role":"assistant","content":null}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"reasoning_content":"Think"}}]}\r\n\r\n');
        res.write('data: {"choices":[{"delta":{"content":"Hel');
        res.write('lo"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"calc"}}]}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"x\\":2}"}}]}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        res.write('data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":2}}}\n\n');
        res.end('data: [DONE]\n\n');
    }, async ({ url, requests }) => {
        const client = clientFor(url, { apiKey: 'secret' });
        const events: StreamEvent[] = [];
        await client.streamChatCompletion({
            model: 'local:model:1',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ type: 'function', function: { name: 'calc', description: 'Calculate', parameters: { type: 'object', properties: {} } } }],
            tool_choice: 'required',
            reasoning_effort: 'high',
        }, event => events.push(event));

        assert.deepEqual(events, [
            { type: 'reasoning', text: 'Think' },
            { type: 'text', text: 'Hello' },
            { type: 'toolCall', callId: 'call_1', name: 'calc', input: { x: 2 } },
            { type: 'finish', reason: 'tool_calls' },
            { type: 'usage', usage: { promptTokens: 11, completionTokens: 4, totalTokens: 15, cachedTokens: 2 } },
        ]);

        const request = requests[0];
        assert.equal(request?.method, 'POST');
        assert.equal(request?.url, '/inference/v1/chat/completions');
        assert.equal(request?.headers.authorization, 'Bearer secret');
        assert.equal(request?.headers['content-type'], 'application/json');
        assert.equal(request?.headers.accept, 'text/event-stream');
        const body = JSON.parse(request?.body ?? '{}');
        assert.equal(body.model, 'local:model:1');
        assert.equal(body.stream, true);
        assert.deepEqual(body.stream_options, { include_usage: true });
        assert.equal(body.tool_choice, 'required');
        assert.equal(body.reasoning_effort, 'high');
        assert.equal(body.tools[0].function.name, 'calc');
        assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
    });
});

test('streamChatCompletion supports JSON non-stream responses', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            id: 'chatcmpl-1',
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: 'Fallback answer',
                    tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
                },
                finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
        }));
    }, async ({ url }) => {
        const events: StreamEvent[] = [];
        await clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, event => events.push(event));
        assert.deepEqual(events, [
            { type: 'text', text: 'Fallback answer' },
            { type: 'toolCall', callId: 'call_9', name: 'lookup', input: { q: 'x' } },
            { type: 'finish', reason: 'tool_calls' },
            { type: 'usage', usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 } },
        ]);
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('data: {"choices":[{"delta":{"content":"mislabeled sse"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }, async ({ url }) => {
        const events: StreamEvent[] = [];
        await clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, event => events.push(event));
        assert.deepEqual(events, [
            { type: 'text', text: 'mislabeled sse' },
            { type: 'finish', reason: 'stop' },
        ]);
    });
});

test('streamChatCompletion surfaces HTTP, stream and protocol errors', async () => {
    await withServer((req, res) => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad tools' } }));
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), (error: unknown) => {
            assert.ok(error instanceof MagnitudeHttpError);
            assert.equal(error.status, 400);
            assert.equal(error.message, 'Magnitude returned HTTP 400: bad tools');
            return true;
        });
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"error":{"message":"model overloaded"}}\n\n');
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), /Magnitude stream error: model overloaded/);
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {not json}\n\n');
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), /invalid stream chunk/);
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), /without returning any content/);
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'json error' } }));
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), /Magnitude error: json error/);
    });

    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('totally unexpected');
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), /unexpected response/);
    });
});

test('streamChatCompletion handles a clean end without finish_reason', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    }, async ({ url }) => {
        const events: StreamEvent[] = [];
        await clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, event => events.push(event));
        assert.deepEqual(events, [
            { type: 'text', text: 'partial' },
            { type: 'finish', reason: undefined },
        ]);
    });
});

test('streamChatCompletion aborts during streaming', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
        // Keep the stream open; the client will abort.
    }, async ({ url }) => {
        const controller = new AbortController();
        const events: StreamEvent[] = [];
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, event => {
            events.push(event);
            if (event.type === 'text') {
                controller.abort();
            }
        }, { signal: controller.signal }), (error: unknown) => {
            assert.ok(isAbortLike(error));
            return true;
        });
        assert.deepEqual(events, [{ type: 'text', text: 'first' }]);
    });

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(clientFor('http://127.0.0.1:1').streamChatCompletion({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
    }, () => undefined, { signal: aborted.signal }), (error: unknown) => {
        assert.ok(error instanceof RequestAbortedError);
        return true;
    });
});

test('streamChatCompletion reports interrupted connections', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        setTimeout(() => res.socket?.destroy(), 20);
    }, async ({ url }) => {
        await assert.rejects(clientFor(url).streamChatCompletion({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
        }, () => undefined), (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            assert.match(message, /Cannot reach Magnitude|premature|interrupted|socket hang up/i);
            return true;
        });
    });
});

test('custom Authorization header overrides the apiKey bearer token', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
    }, async ({ url, requests }) => {
        const client = clientFor(url, { apiKey: 'key', headers: { authorization: 'Bearer custom' } });
        await client.listModels();
        assert.equal(requests[0]?.headers.authorization, 'Bearer custom');
    });
});
