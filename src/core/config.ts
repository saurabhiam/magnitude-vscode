/**
 * Configuration resolution shared by model discovery and chat requests.
 * Provider-group configuration (from Manage Models) takes precedence over
 * `magnitude.*` settings, which take precedence over defaults.
 */

export const DEFAULT_ENDPOINT = 'http://127.0.0.1:10100';
export const DEFAULT_TIMEOUT_MINUTES = 10;

export interface ResolvedConfig {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
	/** Configured model allowlist, or undefined to expose all models. */
	readonly models: readonly string[] | undefined;
	readonly reasoningOverrides: Readonly<Record<string, string>>;
}

const RESERVED_HEADERS = new Set([
	'host',
	'connection',
	'content-length',
	'transfer-encoding',
	'accept-encoding',
	'expect',
	'upgrade',
]);

const VALID_HEADER_NAME = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeHeaderValue(value: unknown): string | undefined {
	if (typeof value !== 'string' && typeof value !== 'number') {
		return undefined;
	}
	const trimmed = String(value).trim();
	if (trimmed.length === 0 || trimmed.length > 8192) {
		return undefined;
	}
	// Reject CR/LF and other control characters to prevent header injection.
	if (/[\x00-\x1F\x7F]/.test(trimmed)) {
		return undefined;
	}
	return trimmed;
}

function collectHeaders(...sources: unknown[]): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const source of sources) {
		if (!isRecord(source)) {
			continue;
		}
		for (const [rawKey, rawValue] of Object.entries(source)) {
			const key = rawKey.trim();
			if (!key || key.length > 256 || !VALID_HEADER_NAME.test(key)) {
				continue;
			}
			const lower = key.toLowerCase();
			if (RESERVED_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')) {
				continue;
			}
			const value = sanitizeHeaderValue(rawValue);
			if (value === undefined) {
				continue;
			}
			// Reject duplicates that differ only by case; last one wins.
			for (const existing of Object.keys(headers)) {
				if (existing.toLowerCase() === lower) {
					delete headers[existing];
				}
			}
			headers[key] = value;
		}
	}
	return headers;
}

/**
 * Accepts a bare service URL or any URL copied from Magnitude (base API URL,
 * chat completions endpoint, Anthropic base URL) and returns the service root.
 */
export function normalizeBaseUrl(input: string): string {
	let candidate = input.trim();
	if (candidate.length === 0) {
		return DEFAULT_ENDPOINT;
	}
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
		candidate = `http://${candidate}`;
	}
	let url: URL;
	try {
		url = new URL(candidate);
	} catch {
		throw new Error(`"${input}" is not a valid Magnitude URL. Expected something like ${DEFAULT_ENDPOINT}.`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`Magnitude URL must use http or https, got "${url.protocol}".`);
	}
	url.hash = '';
	url.search = '';

	let pathname = url.pathname.replace(/\/+$/g, '');
	const suffixPatterns: RegExp[] = [
		/\/inference\/v1\/chat\/completions$/i,
		/\/inference\/v1\/models$/i,
		/\/inference\/v1\/responses$/i,
		/\/inference\/anthropic\/v1\/messages\/count_tokens$/i,
		/\/inference\/anthropic\/v1\/messages$/i,
		/\/inference\/v1$/i,
		/\/inference\/anthropic$/i,
		/\/inference$/i,
		/\/health$/i,
	];
	for (const pattern of suffixPatterns) {
		const stripped = pathname.replace(pattern, '');
		if (stripped !== pathname) {
			pathname = stripped;
			break;
		}
	}
	pathname = pathname.replace(/\/+$/g, '');

	return `${url.protocol}//${url.host}${pathname}`;
}

function readPositiveNumber(value: unknown): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return value;
}

function readStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const items = value
		.filter((item): item is string => typeof item === 'string')
		.map(item => item.trim())
		.filter(item => item.length > 0);
	return items.length > 0 ? items : undefined;
}

function readStringMap(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!isRecord(value)) {
		return out;
	}
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw !== 'string') {
			continue;
		}
		const trimmedKey = key.trim();
		const trimmedValue = raw.trim();
		if (trimmedKey.length > 0 && trimmedValue.length > 0) {
			out[trimmedKey] = trimmedValue;
		}
	}
	return out;
}

export function resolveConfig(
	providerConfiguration: unknown,
	settings: unknown,
	env?: Readonly<Record<string, string | undefined>>
): ResolvedConfig {
	const provider = isRecord(providerConfiguration) ? providerConfiguration : {};
	const config = isRecord(settings) ? settings : {};

	const providerUrl = typeof provider.url === 'string' && provider.url.trim().length > 0 ? provider.url : undefined;
	const settingsUrl = typeof config.endpoint === 'string' && config.endpoint.trim().length > 0 ? config.endpoint : undefined;
	const baseUrl = normalizeBaseUrl(providerUrl ?? settingsUrl ?? DEFAULT_ENDPOINT);

	const providerKey = typeof provider.apiKey === 'string' && provider.apiKey.trim().length > 0 ? provider.apiKey.trim() : undefined;
	const envKey = typeof env?.MAGNITUDE_API_KEY === 'string' && env.MAGNITUDE_API_KEY.trim().length > 0
		? env.MAGNITUDE_API_KEY.trim()
		: undefined;
	const apiKey = providerKey ?? envKey ?? '';

	const headers = collectHeaders(config.headers, provider.headers);

	const timeoutMinutesRaw = readPositiveNumber(config.inferenceTimeoutMinutes)
		?? readPositiveNumber(Number(config.inferenceTimeoutMinutes));
	const timeoutMinutes = timeoutMinutesRaw === undefined
		? DEFAULT_TIMEOUT_MINUTES
		: Math.min(60, Math.max(1, timeoutMinutesRaw));

	return {
		baseUrl,
		apiKey,
		headers,
		timeoutMs: Math.round(timeoutMinutes * 60_000),
		models: readStringList(provider.models),
		reasoningOverrides: readStringMap(config.reasoningEffortOverrides),
	};
}

export function filterMagnitudeModels<T extends { readonly id: string; readonly name?: string }>(
	models: readonly T[],
	allowlist: readonly string[] | undefined
): T[] {
	if (!allowlist || allowlist.length === 0) {
		return [...models];
	}
	const wantedIds = new Set(allowlist);
	const wantedNames = new Set(allowlist.map(item => item.toLowerCase()));
	return models.filter(model =>
		wantedIds.has(model.id)
		|| (typeof model.name === 'string' && wantedNames.has(model.name.toLowerCase()))
	);
}

export function configCacheKey(config: Pick<ResolvedConfig, 'baseUrl' | 'apiKey' | 'headers'>): string {
	return JSON.stringify([config.baseUrl, config.apiKey, Object.entries(config.headers).sort()]);
}
