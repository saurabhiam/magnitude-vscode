/**
 * Minimal HTTP transport built on node:http / node:https.
 *
 * We avoid global fetch here on purpose: undici applies a default 300s
 * headersTimeout, but Magnitude can legitimately take several minutes to load
 * a model on the first request. This transport applies only the timeout the
 * caller asks for, and that timeout covers waiting for response headers only —
 * streaming bodies may take as long as the model needs.
 */

import * as http from 'node:http';
import * as https from 'node:https';
import { RequestAbortedError, RequestTimeoutError } from './errors';

export interface HttpRequestOptions {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	/** Time to wait for response headers. Omitted or <= 0 means no timeout. */
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface HttpResponse {
	status: number;
	headers: http.IncomingHttpHeaders;
	stream: http.IncomingMessage;
	/** Tears down the request and the response stream. */
	destroy(error?: Error): void;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function hasHeader(headers: Record<string, string>, name: string): boolean {
	const lower = name.toLowerCase();
	return Object.keys(headers).some(key => key.toLowerCase() === lower);
}

export function httpRequest(options: HttpRequestOptions): Promise<HttpResponse> {
	return new Promise<HttpResponse>((resolve, reject) => {
		let url: URL;
		try {
			url = new URL(options.url);
		} catch {
			reject(new Error(`Invalid URL: ${options.url}`));
			return;
		}

		let transport: typeof http | typeof https;
		if (url.protocol === 'http:') {
			transport = http;
		} else if (url.protocol === 'https:') {
			transport = https;
		} else {
			reject(new Error(`Unsupported URL protocol "${url.protocol}" in ${options.url}`));
			return;
		}

		const signal = options.signal;
		if (signal?.aborted) {
			reject(new RequestAbortedError());
			return;
		}

		const headers: Record<string, string> = { 'Accept-Encoding': 'identity', ...options.headers };
		const body = options.body;
		if (body !== undefined && !hasHeader(headers, 'content-length')) {
			headers['Content-Length'] = String(Buffer.byteLength(body));
		}

		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		let req: http.ClientRequest | undefined;

		const cleanup = () => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			signal?.removeEventListener('abort', onAbort);
		};

		const fail = (error: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			reject(error);
		};

		const onAbort = () => {
			const error = new RequestAbortedError();
			req?.destroy(error);
			fail(error);
		};

		signal?.addEventListener('abort', onAbort, { once: true });

		try {
			req = transport.request(url, { method: options.method ?? 'GET', headers }, res => {
				if (settled) {
					res.resume();
					return;
				}
				settled = true;
				cleanup();

				const onStreamAbort = () => {
					if (!res.destroyed) {
						res.destroy(new RequestAbortedError());
					}
				};
				signal?.addEventListener('abort', onStreamAbort, { once: true });
				res.once('close', () => {
					signal?.removeEventListener('abort', onStreamAbort);
				});
				if (signal?.aborted) {
					onStreamAbort();
				}

				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					stream: res,
					destroy: (error?: Error) => {
						if (!res.destroyed) {
							res.destroy(error);
						}
						if (req && !req.destroyed) {
							req.destroy();
						}
					},
				});
			});

			req.on('error', error => {
				fail(error);
			});

			if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
				timer = setTimeout(() => {
					if (settled) {
						return;
					}
					const error = new RequestTimeoutError(options.timeoutMs ?? 0);
					req?.destroy(error);
					fail(error);
				}, options.timeoutMs);
			}

			if (body !== undefined) {
				req.write(body);
			}
			req.end();
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

export async function readBody(stream: AsyncIterable<Buffer | string>, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of stream) {
		const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
		total += buffer.length;
		if (total > maxBytes) {
			throw new Error(`Response body exceeded ${maxBytes} bytes.`);
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}
