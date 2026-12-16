/**
 * Incremental Server-Sent Events parser following the WHATWG event-stream
 * field rules: lines end with CRLF, LF or CR, multiple `data:` lines in one
 * event are joined with `\n`, comment lines start with `:` and blank lines
 * dispatch the event.
 */

const DONE_MARKER = '[DONE]';

export class SseParser {
	private buffer = '';
	private dataLines: string[] = [];

	/** Feeds a decoded text chunk and returns complete event payloads. */
	push(chunk: string): string[] {
		if (chunk.length > 0) {
			this.buffer += chunk;
		}
		const events: string[] = [];
		let consumed = 0;

		while (consumed < this.buffer.length) {
			let lf = this.buffer.indexOf('\n', consumed);
			let cr = this.buffer.indexOf('\r', consumed);

			let lineEnd = -1;
			let skip = 0;

			if (cr !== -1 && (lf === -1 || cr < lf)) {
				// Hold a trailing CR: the next chunk may begin with the LF of a CRLF pair.
				if (cr === this.buffer.length - 1) {
					break;
				}
				lineEnd = cr;
				skip = this.buffer[cr + 1] === '\n' ? 2 : 1;
			} else if (lf !== -1) {
				lineEnd = lf;
				skip = 1;
			} else {
				break;
			}

			const line = this.buffer.slice(consumed, lineEnd);
			consumed = lineEnd + skip;
			this.processLine(line, events);
		}

		this.buffer = this.buffer.slice(consumed);
		return events;
	}

	/** Flushes any buffered line and pending event at end of stream. */
	finish(): string[] {
		const events: string[] = [];
		if (this.buffer.length > 0) {
			for (const line of this.buffer.split(/\r\n|\n|\r/)) {
				this.processLine(line, events);
			}
			this.buffer = '';
		}
		this.dispatch(events);
		return events;
	}

	private processLine(line: string, events: string[]): void {
		if (line === '') {
			this.dispatch(events);
			return;
		}
		if (line.startsWith(':')) {
			return;
		}
		const colon = line.indexOf(':');
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? '' : line.slice(colon + 1);
		if (value.startsWith(' ')) {
			value = value.slice(1);
		}
		if (field === 'data') {
			this.dataLines.push(value);
		}
		// event:, id: and retry: fields are not needed for chat completions.
	}

	private dispatch(events: string[]): void {
		if (this.dataLines.length === 0) {
			return;
		}
		const payload = this.dataLines.join('\n');
		this.dataLines = [];
		events.push(payload);
	}
}

export const SSE_DONE = DONE_MARKER;
