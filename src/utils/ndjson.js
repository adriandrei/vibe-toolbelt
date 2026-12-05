// Newline-delimited JSON streams: NDJSON (https://github.com/ndjson/ndjson-spec)
// and JSON Lines (https://jsonlines.org), one JSON value per line, as Ollama,
// Elasticsearch and many log and LLM APIs stream them. An incremental parser:
//
// - UTF-8, decoded across chunk boundaries; one leading BOM is ignored
// - lines end with LF; a CR before it (CRLF) and other whitespace around the
//   value don't matter, and blank lines are skipped (both specs allow this)
// - the last line counts even without a final line break (JSON Lines allows it)
// - each line is parsed on its own: an invalid one is reported, with the
//   parser's message, and doesn't stop the stream
//
//   const parser = createNdjsonParser({ onLine })
//   parser.feed(chunk)          // Uint8Array, ArrayBuffer or string
//   parser.end()

const LF = '\n'

/**
 * @param {object} handlers
 * @param {(line: { line: number, text: string, value?: unknown, error: string | null }) => void} [handlers.onLine]
 *   each non-blank line: its 1-based number in the stream, its text (trimmed),
 *   and the parsed value, or the error when it isn't valid JSON
 */
export function createNdjsonParser({ onLine } = {}) {
    let decoder = null
    let started = false
    let pending = '' // text after the last line break
    let lineNumber = 0
    let ended = false

    const emit = (raw) => {
        lineNumber++
        const text = raw.trim()
        if (!text) return
        let value
        let error = null
        try {
            value = JSON.parse(text)
        } catch (e) {
            error = e.message
        }
        onLine?.(error === null ? { line: lineNumber, text, value, error } : { line: lineNumber, text, error })
    }

    const feedText = (text) => {
        let start = 0
        if (!started && text.length > 0) {
            started = true
            if (text.charCodeAt(0) === 0xfeff) start = 1
        }
        let at = text.indexOf(LF, start)
        while (at !== -1) {
            const line = pending + text.slice(start, at)
            pending = ''
            start = at + 1
            emit(line)
            at = text.indexOf(LF, start)
        }
        pending += text.slice(start)
    }

    return {
        /** Adds the next chunk: bytes (decoded as UTF-8) or already decoded text. */
        feed(chunk) {
            if (ended) return
            if (typeof chunk === 'string') {
                feedText(chunk)
                return
            }
            decoder ??= new TextDecoder('utf-8', { ignoreBOM: true })
            feedText(decoder.decode(chunk, { stream: true }))
        },
        /** The stream has ended: a last line without a line break is read too. */
        end() {
            if (ended) return
            if (decoder) feedText(decoder.decode())
            ended = true
            if (pending.trim()) emit(pending)
            pending = ''
        },
    }
}

const NDJSON_TYPES = new Set([
    'application/x-ndjson',
    'application/ndjson',
    'application/jsonl',
    'application/x-jsonl',
    'application/jsonlines',
    'application/x-jsonlines',
    'application/json-lines',
    'application/stream+json',
    'application/x-json-stream',
])

/**
 * How to read a streamed response, from its Content-Type: 'sse' for
 * text/event-stream, 'ndjson' for NDJSON and JSON Lines types, otherwise null.
 */
export function streamFormatOf(contentType) {
    const essence = String(contentType ?? '').split(';')[0].trim().toLowerCase()
    if (essence === 'text/event-stream') return 'sse'
    if (NDJSON_TYPES.has(essence)) return 'ndjson'
    return null
}
