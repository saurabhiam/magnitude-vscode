/**
 * Error types shared by the Magnitude client. Kept free of VS Code imports so
 * the transport can be exercised against a fake server in unit tests.
 */

export class RequestAbortedError extends Error {
	constructor() {
		super('The request was aborted.');
		this.name = 'RequestAbortedError';
	}
}

export class RequestTimeoutError extends Error {
	constructor(readonly timeoutMs: number) {
		super(`No response headers within ${timeoutMs}ms.`);
		this.name = 'RequestTimeoutError';
	}
}

export class MagnitudeConnectionError extends Error {
	constructor(
		readonly baseUrl: string,
		readonly code: string | undefined,
		message: string,
		options?: { cause?: unknown }
	) {
		super(message, options);
		this.name = 'MagnitudeConnectionError';
	}
}

export class MagnitudeHttpError extends Error {
	constructor(
		readonly status: number,
		readonly rawBody: string,
		message: string
	) {
		super(message);
		this.name = 'MagnitudeHttpError';
	}
}

export class MagnitudeTimeoutError extends Error {
	constructor(
		readonly baseUrl: string,
		readonly timeoutMs: number,
		message: string
	) {
		super(message);
		this.name = 'MagnitudeTimeoutError';
	}
}

export function isAbortLike(error: unknown): boolean {
	if (error instanceof RequestAbortedError) {
		return true;
	}
	if (error instanceof Error) {
		return error.name === 'AbortError' || error.name === 'RequestAbortedError';
	}
	return false;
}
