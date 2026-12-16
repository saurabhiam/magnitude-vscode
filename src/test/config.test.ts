import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    DEFAULT_ENDPOINT,
    configCacheKey,
    filterMagnitudeModels,
    normalizeBaseUrl,
    resolveConfig,
} from '../core/config';

test('normalizeBaseUrl accepts service URLs and copied endpoint URLs', () => {
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/v1'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/v1/'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/v1/chat/completions'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/v1/models'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/anthropic'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/anthropic/v1/messages'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/anthropic/v1/messages/count_tokens'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/health'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('127.0.0.1:10100'), 'http://127.0.0.1:10100');
    assert.equal(normalizeBaseUrl('https://gpu-box.lan:8443'), 'https://gpu-box.lan:8443');
    assert.equal(normalizeBaseUrl('http://localhost:10100/magnitude/inference/v1'), 'http://localhost:10100/magnitude');
    assert.equal(normalizeBaseUrl('  http://localhost:10100/  '), 'http://localhost:10100');
    assert.equal(normalizeBaseUrl(''), DEFAULT_ENDPOINT);
    assert.equal(normalizeBaseUrl('http://localhost:10100/?x=1#frag'), 'http://localhost:10100');
});

test('normalizeBaseUrl rejects invalid and non-HTTP URLs', () => {
    assert.throws(() => normalizeBaseUrl('ftp://localhost:10100'), /http or https/);
    assert.throws(() => normalizeBaseUrl('not a url'), /not a valid Magnitude URL/);
    assert.throws(() => normalizeBaseUrl('http://'), /not a valid Magnitude URL/);
});

test('resolveConfig applies precedence provider config > settings > env > defaults', () => {
    const config = resolveConfig(
        { url: 'http://group:10100/inference/v1', apiKey: 'group-key', models: [' a ', '', 'b'] },
        { endpoint: 'http://settings:20200', inferenceTimeoutMinutes: 20 },
        { MAGNITUDE_API_KEY: 'env-key' },
    );
    assert.equal(config.baseUrl, 'http://group:10100');
    assert.equal(config.apiKey, 'group-key');
    assert.equal(config.timeoutMs, 20 * 60_000);
    assert.deepEqual(config.models, ['a', 'b']);
});

test('resolveConfig falls back to settings and environment', () => {
    const config = resolveConfig(undefined, { endpoint: 'http://settings:20200' }, { MAGNITUDE_API_KEY: 'env-key' });
    assert.equal(config.baseUrl, 'http://settings:20200');
    assert.equal(config.apiKey, 'env-key');
    assert.equal(config.timeoutMs, 10 * 60_000);

    const defaults = resolveConfig(undefined, undefined, {});
    assert.equal(defaults.baseUrl, DEFAULT_ENDPOINT);
    assert.equal(defaults.apiKey, '');
    assert.equal(defaults.timeoutMs, 10 * 60_000);
    assert.equal(defaults.models, undefined);
    assert.deepEqual(defaults.headers, {});
    assert.deepEqual(defaults.reasoningOverrides, {});
});

test('resolveConfig handles malformed settings gracefully', () => {
    const config = resolveConfig(
        { url: 42, models: 'not-an-array' },
        { endpoint: '   ', inferenceTimeoutMinutes: 0 },
        {},
    );
    assert.equal(config.baseUrl, DEFAULT_ENDPOINT);
    assert.equal(config.timeoutMs, 10 * 60_000);

    const clampedHigh = resolveConfig(undefined, { inferenceTimeoutMinutes: 999 }, {});
    assert.equal(clampedHigh.timeoutMs, 60 * 60_000);
    const clampedLow = resolveConfig(undefined, { inferenceTimeoutMinutes: 0.1 }, {});
    // 0.1 is positive, then clamped to the 1 minute minimum.
    assert.equal(clampedLow.timeoutMs, 60_000);
    const stringTimeout = resolveConfig(undefined, { inferenceTimeoutMinutes: '15' as unknown as number }, {});
    assert.equal(stringTimeout.timeoutMs, 15 * 60_000);
});

test('resolveConfig sanitizes and merges custom headers', () => {
    const config = resolveConfig(
        {
            headers: {
                'X-Group': 'group',
                'X-Override': 'from-group',
                'Authorization': 'Bearer custom',
                'Bad Header': 'nope',
                'X-Bad-Value': 'line\nbreak',
                'Host': 'evil.example',
                'Content-Length': '5',
                'Connection': 'close',
                'Proxy-Authorization': 'secret',
            },
        },
        {
            headers: {
                'X-Settings': 'settings',
                'x-override': 'from-settings',
                'X-Number': 42,
            },
        },
        {},
    );
    assert.deepEqual(config.headers, {
        'X-Settings': 'settings',
        'X-Number': '42',
        'X-Group': 'group',
        'X-Override': 'from-group',
        'Authorization': 'Bearer custom',
    });
});

test('resolveConfig reads reasoning effort overrides', () => {
    const config = resolveConfig(undefined, {
        reasoningEffortOverrides: {
            'hf:model': ' low ',
            'display name': 'high',
            empty: ' ',
            numeric: 5,
        },
    }, {});
    assert.deepEqual(config.reasoningOverrides, { 'hf:model': 'low', 'display name': 'high' });
});

test('filterMagnitudeModels matches by exact id or case-insensitive name', () => {
    const models = [
        { id: 'local:qwen:1', name: 'Qwen' },
        { id: 'hf:gemma:2', name: 'Gemma 4' },
    ];
    assert.deepEqual(filterMagnitudeModels(models, undefined), models);
    assert.deepEqual(filterMagnitudeModels(models, []), models);
    assert.deepEqual(filterMagnitudeModels(models, ['hf:gemma:2']).map(m => m.id), ['hf:gemma:2']);
    assert.deepEqual(filterMagnitudeModels(models, ['gemma 4']).map(m => m.id), ['hf:gemma:2']);
    assert.deepEqual(filterMagnitudeModels(models, ['missing']), []);
    assert.deepEqual(filterMagnitudeModels(models, ['LOCAL:QWEN:1']), []);
});

test('configCacheKey distinguishes base URL, key and headers regardless of header order', () => {
    const a = configCacheKey({ baseUrl: 'http://a:1', apiKey: 'k', headers: { A: '1', B: '2' } });
    const b = configCacheKey({ baseUrl: 'http://a:1', apiKey: 'k', headers: { B: '2', A: '1' } });
    const c = configCacheKey({ baseUrl: 'http://a:1', apiKey: 'other', headers: { A: '1', B: '2' } });
    assert.equal(a, b);
    assert.notEqual(a, c);
});
