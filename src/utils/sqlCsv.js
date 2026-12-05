// CSV and TSV for the SQL Playground: a streaming parser (RFC 4180 quoting,
// "" escapes, CR, LF or CRLF line ends, line breaks inside quoted fields),
// delimiter and header detection, and column types (INTEGER, REAL or TEXT).
// Pure functions: the SQL worker (src/workers/sql.worker.js) streams files
// through them, twice: once to find the column types, once to insert.

import { uniqueColumnNames } from './sqlNames.js'

export const DELIMITERS = [',', '\t', ';', '|']
export const DELIMITER_NAMES = { ',': 'comma', '\t': 'tab', ';': 'semicolon', '|': 'pipe' }

// How much text is looked at to guess the delimiter and the header
export const SAMPLE_CHARS = 64 * 1024
const SAMPLE_ROWS = 100

// Value classes, combined as bits per column
export const T_NULL = 0
export const T_INTEGER = 1
export const T_REAL = 2
export const T_TEXT = 4

const QUOTE = 34
const LF = 10
const CR = 13

/** The text without a byte order mark (U+FEFF) at the start. */
export function stripBom(text) {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Streaming CSV parser. push(text) returns the rows that piece of text
 * completes (arrays of strings) and end() the last one. Blank lines are
 * skipped. Lenient like spreadsheet apps: a quote inside an unquoted field is
 * kept as is, and text after a closing quote is added to the field. A quote
 * that is never closed takes the rest of the input into its field;
 * `unclosedQuote` and `quoteRow` (1-based) report it.
 */
export function createCsvParser(delimiter = ',') {
    if (typeof delimiter !== 'string' || delimiter.length !== 1 || '"\r\n'.includes(delimiter)) {
        throw new Error('The delimiter must be one character other than a quote or a line break.')
    }
    const DELIM = delimiter.charCodeAt(0)
    let state = 0 // 0 start of a field, 1 unquoted field, 2 quoted field, 3 quote seen inside a quoted field
    let field = ''
    let row = []
    let rows = 0 // rows completed so far
    let pendingCR = false // a row ended with the last CR of a piece: skip a LF that starts the next one
    let unclosedQuote = false
    let quoteRow = 0

    const finishRow = (out) => {
        // A line holding only spaces is blank too
        if (!(row.length === 1 && row[0].trim() === '')) {
            out.push(row)
            rows++
        }
        row = []
    }

    function push(text, out = []) {
        const n = text.length
        let i = 0
        if (pendingCR) {
            pendingCR = false
            if (n > 0 && text.charCodeAt(0) === LF) i = 1
        }
        let start = i
        for (; i < n; i++) {
            const c = text.charCodeAt(i)
            if (state === 2) {
                if (c === QUOTE) {
                    field += text.slice(start, i)
                    state = 3
                }
                continue
            }
            if (state === 1) {
                if (c !== DELIM && c !== LF && c !== CR) continue
                row.push(field + text.slice(start, i))
                field = ''
            } else if (state === 3) {
                if (c === QUOTE) {
                    // "" inside quotes is one quote
                    field += '"'
                    state = 2
                    start = i + 1
                    continue
                }
                if (c !== DELIM && c !== LF && c !== CR) {
                    state = 1
                    start = i
                    continue
                }
                row.push(field)
                field = ''
            } else {
                if (c === QUOTE) {
                    state = 2
                    start = i + 1
                    quoteRow = rows + 1
                    continue
                }
                if (c !== DELIM && c !== LF && c !== CR) {
                    state = 1
                    start = i
                    continue
                }
                // An empty field (a line break with nothing before it is a blank line)
                if (c === DELIM || row.length > 0) row.push('')
            }
            // c is a delimiter or a line break
            state = 0
            start = i + 1
            if (c === DELIM) continue
            if (row.length) finishRow(out)
            if (c === CR) {
                if (i + 1 < n) {
                    if (text.charCodeAt(i + 1) === LF) {
                        i++
                        start = i + 1
                    }
                } else {
                    pendingCR = true
                }
            }
        }
        if (state === 1 || state === 2) field += text.slice(start, n)
        return out
    }

    function end(out = []) {
        pendingCR = false
        if (state === 2) {
            unclosedQuote = true
            row.push(field)
        } else if (state === 1 || state === 3) {
            row.push(field)
        } else if (row.length > 0) {
            // The input ended right after a delimiter: "a,b," has an empty last field
            row.push('')
        }
        field = ''
        state = 0
        if (row.length) finishRow(out)
        return out
    }

    return {
        push,
        end,
        get unclosedQuote() {
            return unclosedQuote
        },
        get quoteRow() {
            return quoteRow
        },
    }
}

/** Parses a whole string. */
export function parseCsvRows(text, delimiter = ',') {
    const parser = createCsvParser(delimiter)
    const rows = parser.push(text)
    parser.end(rows)
    return rows
}

const INTEGER_RE = /^-?(?:0|[1-9]\d*)$/
const REAL_RE = /^-?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/

function fitsInt64(text) {
    const negative = text.charCodeAt(0) === 45
    const digits = negative ? text.slice(1) : text
    if (digits.length < 19) return true
    if (digits.length > 19) return false
    // Same length, so comparing the strings compares the numbers
    return digits <= (negative ? '9223372036854775808' : '9223372036854775807')
}

/**
 * The class of one CSV value: T_NULL (empty or spaces), T_INTEGER, T_REAL or
 * T_TEXT. Only plain numbers count as numbers: "007", "+44 20…", "1,234",
 * "$5", "1.0e999" and dates are text, so nothing is lost when they're stored.
 */
export function classifyValue(raw) {
    const text = raw.trim()
    if (!text) return T_NULL
    const c = text.charCodeAt(0)
    if (!((c >= 48 && c <= 57) || c === 45 || c === 46)) return T_TEXT
    if (INTEGER_RE.test(text)) return fitsInt64(text) ? T_INTEGER : T_TEXT
    if (REAL_RE.test(text) && Number.isFinite(Number(text))) return T_REAL
    return T_TEXT
}

/** INTEGER, REAL or TEXT for a column whose values had these class bits. */
export function typeFromBits(bits) {
    if (bits & T_TEXT) return 'TEXT'
    if (bits & T_REAL) return 'REAL'
    if (bits & T_INTEGER) return 'INTEGER'
    return 'TEXT'
}

/**
 * A CSV value ready to be stored in a column of the given type: empty values
 * (and spaces) are NULL, numbers are numbers (BigInt beyond 2^53), text is
 * kept exactly as it was. A value that doesn't fit the type (only possible if
 * the file changed between the two passes) is kept as text.
 */
export function convertValue(raw, type) {
    if (raw === undefined || raw === null) return null
    if (type === 'TEXT') return raw.trim() === '' ? null : raw
    const text = raw.trim()
    if (!text) return null
    if (type === 'INTEGER') {
        if (!INTEGER_RE.test(text)) return raw
        const n = Number(text)
        return Number.isSafeInteger(n) ? n : BigInt(text)
    }
    const n = Number(text)
    return REAL_RE.test(text) && Number.isFinite(n) ? n : raw
}

/** A row converted for the given column types, padded with NULLs (extra fields are dropped). */
export function convertRow(row, types) {
    const out = new Array(types.length)
    for (let i = 0; i < types.length; i++) out[i] = convertValue(row[i], types[i])
    return out
}

/**
 * Collects what pass 1 learns about the data rows: their count, the widest
 * row, the narrowest one and each column's value classes.
 */
export function createCsvStats() {
    let rows = 0
    let width = 0
    let minWidth = Infinity
    const bits = []
    return {
        add(row) {
            rows++
            if (row.length > width) width = row.length
            if (row.length < minWidth) minWidth = row.length
            for (let i = 0; i < row.length; i++) {
                const b = bits[i] | 0
                if (b & T_TEXT) continue
                bits[i] = b | classifyValue(row[i])
            }
        },
        get rows() {
            return rows
        },
        get width() {
            return width
        },
        get minWidth() {
            return rows ? minWidth : 0
        },
        types(count = width) {
            return Array.from({ length: count }, (_, i) => typeFromBits(bits[i] | 0))
        },
    }
}

function mostCommonWidth(rows) {
    const freq = new Map()
    for (const r of rows) freq.set(r.length, (freq.get(r.length) || 0) + 1)
    let width = 0
    let count = 0
    for (const [w, k] of freq) {
        if (k > count || (k === count && w > width)) {
            width = w
            count = k
        }
    }
    return { width, consistency: rows.length ? count / rows.length : 0 }
}

/**
 * Guesses the delimiter from the start of the text: the candidate that splits
 * the most lines into the same number (more than one) of fields; on a tie the
 * one that gives more columns, then comma, tab, semicolon, pipe. `complete`
 * says the sample is the whole input (otherwise its last, possibly cut, line
 * is ignored).
 */
export function detectDelimiter(sample, { complete = false } = {}) {
    let best = null
    for (const delimiter of DELIMITERS) {
        const parser = createCsvParser(delimiter)
        const rows = parser.push(sample)
        if (complete) parser.end(rows)
        const { width, consistency } = mostCommonWidth(rows.slice(0, SAMPLE_ROWS))
        if (width < 2) continue
        if (!best || consistency > best.consistency || (consistency === best.consistency && width > best.width)) {
            best = { delimiter, consistency, width }
        }
    }
    return best ? best.delimiter : ','
}

/**
 * Guesses whether the first row is a header, from up to 100 parsed rows.
 * Evidence against: numbers in it above numeric columns, repeated names, its
 * values showing up again in the data. Evidence for: text above numeric
 * columns. With no evidence either way it is a header (most files have one).
 */
export function detectHeader(rows) {
    if (!rows.length) return false
    const [first, ...data] = rows.slice(0, SAMPLE_ROWS)
    const classes = first.map(classifyValue)
    if (classes.every((c) => c === T_NULL)) return false
    if (!data.length) return classes.every((c) => c === T_TEXT || c === T_NULL)
    let score = 0
    const names = first.map((cell) => cell.trim().toLowerCase()).filter(Boolean)
    if (new Set(names).size < names.length) score -= 2
    for (let col = 0; col < first.length; col++) {
        let bits = 0
        for (const r of data) if (col < r.length) bits |= classifyValue(r[col])
        if (bits === T_NULL) continue
        if (!(bits & T_TEXT)) {
            if (classes[col] === T_TEXT) score += 1
            else if (classes[col] !== T_NULL) score -= 1
        } else if (classes[col] === T_TEXT && data.some((r) => r[col] === first[col])) {
            score -= 1
        }
    }
    return score >= 0
}

/**
 * The delimiter and header to use, from the options ('auto' or a value) and
 * the start of the text.
 */
export function inspectCsvSample(sample, { delimiter = 'auto', header = 'auto', complete = false } = {}) {
    const chosen = delimiter === 'auto' || !delimiter ? detectDelimiter(sample, { complete }) : delimiter
    let hasHeader = header
    if (header === 'auto' || header === undefined) {
        const parser = createCsvParser(chosen)
        const rows = parser.push(sample)
        if (complete) parser.end(rows)
        hasHeader = detectHeader(rows)
    }
    return { delimiter: chosen, header: Boolean(hasHeader) }
}

/** Columns ({ name, type }) for a table made from CSV rows. */
export function csvColumns({ header, headerRow = [], width, types }) {
    const size = Math.max(width, header ? headerRow.length : 0, 1)
    const names = uniqueColumnNames(header ? headerRow : [], size)
    return names.map((name, i) => ({ name, type: types[i] || 'TEXT' }))
}

/** Notes about rows that didn't match the header's width, for the import summary. */
export function widthNotes({ header, headerWidth, width, minWidth, rows }) {
    const notes = []
    if (!rows) return notes
    if (header && width > headerWidth) {
        notes.push(`Some rows have more fields than the header: the extra values are in column_${headerWidth + 1}${width > headerWidth + 1 ? ` to column_${width}` : ''}.`)
    }
    const columns = Math.max(width, header ? headerWidth : 0)
    if (minWidth < columns) notes.push('Some rows have fewer fields than others: the missing values are NULL.')
    return notes
}

/**
 * Parses CSV text that is all in memory: delimiter and header detection,
 * types, converted rows. The worker streams big files with the same steps.
 */
export function parseCsvText(text, options = {}) {
    const source = stripBom(String(text))
    const complete = source.length <= SAMPLE_CHARS
    const { delimiter, header } = inspectCsvSample(source.slice(0, SAMPLE_CHARS), { ...options, complete })
    const parser = createCsvParser(delimiter)
    const rows = parser.push(source)
    parser.end(rows)
    const headerRow = header ? rows[0] || [] : []
    const body = header ? rows.slice(1) : rows
    const stats = createCsvStats()
    for (const row of body) stats.add(row)
    const columns = csvColumns({ header, headerRow, width: stats.width, types: stats.types() })
    const types = columns.map((c) => c.type)
    return {
        delimiter,
        header,
        columns,
        rows: body.map((row) => convertRow(row, types)),
        unclosedQuote: parser.unclosedQuote,
        quoteRow: parser.quoteRow,
        notes: widthNotes({ header, headerWidth: headerRow.length, width: stats.width, minWidth: stats.minWidth, rows: stats.rows }),
    }
}
