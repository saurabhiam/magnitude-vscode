/**
 * Token estimation with calibration and caching.
 *
 * Magnitude exposes an Anthropic-compatible `count_tokens` endpoint, which the
 * provider uses when reachable. This estimator backs the local fallback and
 * keeps exact counts in a bounded cache.
 */

import { createHash } from 'node:crypto';

export const DEFAULT_CHARS_PER_TOKEN = 4;
/** Conservative estimate for one image input when no tokenizer is available. */
export const IMAGE_TOKEN_ESTIMATE = 1_000;

const MAX_CACHE_ENTRIES = 2_000;
const REMOTE_FAILURE_COOLDOWN_MS = 10_000;
const MIN_CHARS_PER_TOKEN = 1.5;
const MAX_CHARS_PER_TOKEN = 12;
const CALIBRATION_MIN_CHARS = 500;
const CALIBRATION_ALPHA = 0.25;

export class TokenEstimator {
	private charsPerToken = DEFAULT_CHARS_PER_TOKEN;
	private readonly cache = new Map<string, number>();
	private remoteUnavailableUntil = 0;

	/** Estimates the token count for text and images without calling a server. */
	estimate(text: string, imageCount = 0): number {
		const textTokens = text.length === 0 ? 0 : Math.max(1, Math.ceil(text.length / this.charsPerToken));
		return textTokens + Math.max(0, imageCount) * IMAGE_TOKEN_ESTIMATE;
	}

	/**
	 * Feeds an observed (text length, prompt token count) pair back into the
	 * chars-per-token ratio. Small prompts are ignored because chat framing
	 * overhead dominates them.
	 */
	observe(textChars: number, actualTokens: number): void {
		if (!Number.isFinite(textChars) || !Number.isFinite(actualTokens)) {
			return;
		}
		if (textChars < CALIBRATION_MIN_CHARS || actualTokens < 100) {
			return;
		}
		const sample = textChars / actualTokens;
		if (!Number.isFinite(sample) || sample <= 0) {
			return;
		}
		const clamped = Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, sample));
		this.charsPerToken = this.charsPerToken * (1 - CALIBRATION_ALPHA) + clamped * CALIBRATION_ALPHA;
	}

	get charsPerTokenEstimate(): number {
		return this.charsPerToken;
	}

	getCached(modelId: string, text: string, imageCount = 0): number | undefined {
		return this.cache.get(cacheKey(modelId, text, imageCount));
	}

	setCached(modelId: string, text: string, imageCount: number, tokens: number): void {
		if (!Number.isFinite(tokens) || tokens < 0) {
			return;
		}
		const key = cacheKey(modelId, text, imageCount);
		if (this.cache.has(key)) {
			this.cache.delete(key);
		}
		this.cache.set(key, tokens);
		while (this.cache.size > MAX_CACHE_ENTRIES) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.cache.delete(oldest);
		}
	}

	shouldTryRemote(now = Date.now()): boolean {
		return now >= this.remoteUnavailableUntil;
	}

	noteRemoteSuccess(): void {
		this.remoteUnavailableUntil = 0;
	}

	noteRemoteFailure(now = Date.now()): void {
		this.remoteUnavailableUntil = now + REMOTE_FAILURE_COOLDOWN_MS;
	}

	clear(): void {
		this.cache.clear();
		this.remoteUnavailableUntil = 0;
	}
}

function cacheKey(modelId: string, text: string, imageCount: number): string {
	const hash = createHash('sha1').update(text).digest('base64url');
	return `${modelId}\u0000${imageCount}\u0000${hash}`;
}
