import { describe, expect, it } from 'vitest'
import { createNdjsonParser, streamFormatOf } from './ndjson'

const BOM = String.fromCharCode(0xfeff)
const LINE_SEPARATOR = String.fromCharCode(0x2028)
const utf8 = (text) => new TextEncoder().encode(text)

// Parses a whole stream given as one chunk or a list of chunks (text or bytes)
function parse(chunks) {
    const lines = []
    const parser = createNdjsonParser({ onLine: (line) => lines.push(line) })
    for (const chunk of Array.isArray(chunks) ? chunks : [chunks]) parser.feed(chunk)
    parser.end()
    return lines
}

const values = (lines) => lines.map(l => l.value)

describe('createNdjsonParser', () => {
    it('reads one JSON value per line, of any type', () => {
        const lines = parse('{"a":1}\n[1,2]\n"text"\n42\ntrue\nnull\n')
        expect(values(lines)).toEqual([{ a: 1 }, [1, 2], 'text', 42, true, null])
        expect(lines.map(l => l.line)).toEqual([1, 2, 3, 4, 5, 6])
        expect(lines.every(l => l.error === null)).toBe(true)
    })

    it('keeps each line’s text exactly, so big numbers can be shown as sent', () => {
        const [line] = parse('{"id":12345678901234567890}\n')
        expect(line.text).toBe('{"id":12345678901234567890}')
    })

    it('accepts CRLF and whitespace around values', () => {
        const lines = parse('{"a":1}\r\n  {"b":2}  \r\n')
        expect(lines.map(l => l.text)).toEqual(['{"a":1}', '{"b":2}'])
        expect(values(lines)).toEqual([{ a: 1 }, { b: 2 }])
    })

    it('skips blank lines but counts them in line numbers', () => {
        const lines = parse('{"a":1}\n\n   \n{"b":2}\n')
        expect(lines.map(l => [l.line, l.text])).toEqual([[1, '{"a":1}'], [4, '{"b":2}']])
    })

    it('reads a last line that has no line break', () => {
        expect(values(parse('{"a":1}\n{"b":2}'))).toEqual([{ a: 1 }, { b: 2 }])
        expect(parse('{"a":1}\n   ')).toHaveLength(1)
    })

    it('reports an invalid line and carries on', () => {
        const lines = parse('{"a":1}\n{bad}\n[1,2]\n')
        expect(lines).toHaveLength(3)
        expect(lines[1]).toMatchObject({ line: 2, text: '{bad}' })
        expect(lines[1].error).toMatch(/\S/)
        expect(lines[1]).not.toHaveProperty('value')
        expect(lines[2]).toMatchObject({ line: 3, value: [1, 2], error: null })
    })

    it('splits on LF only: a line separator inside a string is part of the value', () => {
        expect(values(parse(`"a${LINE_SEPARATOR}b"\n`))).toEqual([`a${LINE_SEPARATOR}b`])
    })

    it('ignores a leading BOM, in text or bytes, also split across chunks', () => {
        expect(values(parse(`${BOM}{"a":1}\n`))).toEqual([{ a: 1 }])
        expect(values(parse(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('{"a":1}\n')])))).toEqual([{ a: 1 }])
        expect(values(parse([new Uint8Array([0xef, 0xbb]), new Uint8Array([0xbf, ...utf8('{"a":1}\n')])]))).toEqual([{ a: 1 }])
    })

    it('decodes UTF-8 characters split across chunks', () => {
        const bytes = utf8('{"text":"é€😀"}\n')
        for (let i = 0; i <= bytes.length; i++) {
            expect(values(parse([bytes.slice(0, i), bytes.slice(i)])), `split at byte ${i}`).toEqual([{ text: 'é€😀' }])
        }
    })

    it('ignores input after end()', () => {
        const lines = []
        const parser = createNdjsonParser({ onLine: (l) => lines.push(l) })
        parser.feed('{"a":1}\n')
        parser.end()
        parser.feed('{"b":2}\n')
        parser.end()
        expect(values(lines)).toEqual([{ a: 1 }])
    })
})

describe('chunk boundaries', () => {
    // BOM, CRLF, a blank line, multi-byte characters, an invalid line, and a
    // last line without a line break
    const SAMPLE = `${BOM}{"model":"m","message":{"content":"Hé"},"done":false}\r\n\n`
        + '{"message":{"content":"llo 😀"},"done":false}\nnot json\n{"done":true,"n":12345678901234567890}'
    const bytes = utf8(SAMPLE)
    const EXPECTED = parse(SAMPLE)

    it('parses the sample as expected', () => {
        expect(EXPECTED.map(l => [l.line, l.text, l.error === null])).toEqual([
            [1, '{"model":"m","message":{"content":"Hé"},"done":false}', true],
            [3, '{"message":{"content":"llo 😀"},"done":false}', true],
            [4, 'not json', false],
            [5, '{"done":true,"n":12345678901234567890}', true],
        ])
        expect(parse(bytes)).toEqual(EXPECTED)
    })

    it('gives the same lines split into two chunks at every byte position', () => {
        for (let i = 0; i <= bytes.length; i++) {
            expect(parse([bytes.slice(0, i), bytes.slice(i)]), `split at byte ${i}`).toEqual(EXPECTED)
        }
    })

    it('gives the same lines split at many pairs of positions, and one byte at a time', () => {
        for (let i = 0; i <= bytes.length; i += 3) {
            for (let j = i; j <= bytes.length; j += 5) {
                expect(parse([bytes.slice(0, i), bytes.slice(i, j), bytes.slice(j)]), `split at bytes ${i} and ${j}`).toEqual(EXPECTED)
            }
        }
        expect(parse([...bytes].map(b => new Uint8Array([b])))).toEqual(EXPECTED)
    })
})

describe('streamFormatOf', () => {
    it.each([
        ['text/event-stream', 'sse'],
        ['text/event-stream; charset=utf-8', 'sse'],
        ['application/x-ndjson', 'ndjson'],
        ['Application/JSONL', 'ndjson'],
        ['application/jsonlines; charset=utf-8', 'ndjson'],
        ['application/stream+json', 'ndjson'],
        ['application/json', null],
        ['text/plain', null],
        ['', null],
        [undefined, null],
    ])('%j → %j', (type, format) => {
        expect(streamFormatOf(type)).toBe(format)
    })
})
