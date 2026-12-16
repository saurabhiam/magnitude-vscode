import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { DEFAULT_CHARS_PER_TOKEN, IMAGE_TOKEN_ESTIMATE, TokenEstimator } from '../core/tokens';

test('estimates text using chars per token and adds per-image cost', () => {
    const estimator = new TokenEstimator();
    assert.equal(estimator.estimate(''), 0);
    assert.equal(estimator.estimate('', 2), 2 * IMAGE_TOKEN_ESTIMATE);
    assert.equal(estimator.estimate('a'), 1);
    assert.equal(estimator.estimate('abcd'), 1);
    assert.equal(estimator.estimate('abcde'), 2);
    assert.equal(estimator.estimate('abcd', 1), 1 + IMAGE_TOKEN_ESTIMATE);
    assert.equal(estimator.charsPerTokenEstimate, DEFAULT_CHARS_PER_TOKEN);
});

test('calibrates ratio from sufficiently large observations only', () => {
    const estimator = new TokenEstimator();
    estimator.observe(100, 50); // Too small to calibrate.
    estimator.observe(600, 50); // Too few tokens? 600/50=12, tokens=50 < 100 threshold.
    assert.equal(estimator.charsPerTokenEstimate, 4);

    estimator.observe(550, 100); // sample = 5.5 -> 4*0.75 + 5.5*0.25 = 4.375
    assert.ok(Math.abs(estimator.charsPerTokenEstimate - 4.375) < 1e-9);
    assert.equal(estimator.estimate('abcd'), 1);
    assert.equal(estimator.estimate('a'.repeat(438)), 101); // ceil(438 / 4.375) = 101

    estimator.observe(1000, 50); // actualTokens < 100 so ignored.
    assert.ok(Math.abs(estimator.charsPerTokenEstimate - 4.375) < 1e-9);

    estimator.observe(2000, 100); // sample=20 clamps to 12 -> 4.375*0.75 + 12*0.25 = 6.28125
    assert.ok(Math.abs(estimator.charsPerTokenEstimate - 6.28125) < 1e-9);

    estimator.observe(500, 1000); // sample=0.5 clamps to 1.5
    estimator.observe(500, 1000);
    estimator.observe(500, 1000);
    assert.ok(estimator.charsPerTokenEstimate >= 1.5);

    estimator.observe(NaN, 500);
    estimator.observe(500, NaN);
    estimator.observe(0, 100);
});

test('caches counts by model, text and image count', () => {
    const estimator = new TokenEstimator();
    assert.equal(estimator.getCached('m1', 'hello'), undefined);
    estimator.setCached('m1', 'hello', 0, 3);
    assert.equal(estimator.getCached('m1', 'hello'), 3);
    assert.equal(estimator.getCached('m1', 'hello', 1), undefined);
    assert.equal(estimator.getCached('m2', 'hello'), undefined);
    estimator.setCached('m1', 'hello', 0, 4);
    assert.equal(estimator.getCached('m1', 'hello'), 4);
    estimator.setCached('m1', 'bad', 0, NaN);
    assert.equal(estimator.getCached('m1', 'bad'), undefined);
    estimator.setCached('m1', 'neg', 0, -1);
    assert.equal(estimator.getCached('m1', 'neg'), undefined);
});

test('cache evicts oldest entries beyond capacity', () => {
    const estimator = new TokenEstimator();
    for (let i = 0; i < 2005; i++) {
        estimator.setCached('m', `text-${i}`, 0, i);
    }
    assert.equal(estimator.getCached('m', 'text-0'), undefined);
    assert.equal(estimator.getCached('m', 'text-10'), 10);
    assert.equal(estimator.getCached('m', 'text-2004'), 2004);
});

test('tracks remote availability cooldown and resets on success', () => {
    const estimator = new TokenEstimator();
    assert.equal(estimator.shouldTryRemote(1000), true);
    estimator.noteRemoteFailure(1000);
    assert.equal(estimator.shouldTryRemote(1000), false);
    assert.equal(estimator.shouldTryRemote(10_999), false);
    assert.equal(estimator.shouldTryRemote(11_000), true);
    estimator.noteRemoteSuccess();
    assert.equal(estimator.shouldTryRemote(1000), true);
    estimator.clear();
});
