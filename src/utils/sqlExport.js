// SQL Playground results: CSV, JSON and Markdown exports, and value text.
// Values come from SQLite through the worker: null, number (REAL, or an
// INTEGER within ±2^53), bigint (a larger INTEGER), string or Uint8Array (BLOB).

export const EXPORT_FORMATS = {
    csv: { label: 'CSV', extension: 'csv', mime: 'text/csv;charset=utf-8' },
    json: { label: 'JSON', extension: 'json', mime: 'application/json' },
    markdown: { label: 'Markdown', extension: 'md', mime: 'text/markdown;charset=utf-8' },
}

const CHUNK_CHARS = 8 * 1024 * 1024

/** Lowercase hex for a BLOB. */
export function hex(bytes) {
    let out = ''
    for (let i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16)
    return out
}

/** A value as text, as exported to CSV and shown in full: NULL is ''. */
export function valueText(value) {
    if (value === null || value === undefined) return ''
    if (value instanceof Uint8Array) return hex(value)
    return String(value)
}

/** The SQLite storage class of a value. */
export function storageClass(value) {
    if (value === null || value === undefined) return 'NULL'
    if (typeof value === 'bigint') return 'INTEGER'
    if (typeof value === 'number') return 'REAL'
    if (value instanceof Uint8Array) return 'BLOB'
    return 'TEXT'
}

function csvField(value) {
    if (value === null || value === undefined) return ''
    const text = valueText(value)
    // An empty string is quoted, so it can be told apart from NULL
    if (text === '') return '""'
    return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function jsonValue(value) {
    if (value === null || value === undefined) return 'null'
    if (typeof value === 'bigint') return value.toString()
    if (typeof value === 'number') {
        // JSON has no infinity: SQLite's json() writes ±9e999 for it too
        if (Number.isFinite(value)) return JSON.stringify(value)
        return value > 0 ? '9e999' : value < 0 ? '-9e999' : 'null'
    }
    if (value instanceof Uint8Array) return JSON.stringify(hex(value))
    return JSON.stringify(String(value))
}

function markdownText(text) {
    return text.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>')
}

function markdownValue(value) {
    if (value === null || value === undefined) return 'NULL'
    return markdownText(valueText(value))
}

// JSON keys must differ: a repeated column name gets _2, _3…
export function uniqueKeys(columns) {
    const seen = new Set()
    return columns.map((name) => {
        let key = String(name)
        for (let n = 2; seen.has(key); n++) key = `${name}_${n}`
        seen.add(key)
        return key
    })
}

const isNumericType = (type) => /^(?:INTEGER|REAL)(?:\/(?:INTEGER|REAL))*$/.test(type || '')

/**
 * Writes a result in pieces (strings of about 8 MB), so big exports never
 * need one giant string.
 *   const w = createExportWriter('csv', ['id', 'name']); w.add([1, 'Ada']); w.finish() -> ['id,name\r\n1,Ada\r\n']
 * `types` (per column, e.g. 'INTEGER') right-aligns numbers in Markdown.
 */
export function createExportWriter(format, columns, types = []) {
    if (!EXPORT_FORMATS[format]) throw new Error(`Unknown export format: ${format}`)
    const pieces = []
    let batch = []
    let size = 0
    let count = 0
    const write = (text) => {
        batch.push(text)
        size += text.length
        if (size >= CHUNK_CHARS) {
            pieces.push(batch.join(''))
            batch = []
            size = 0
        }
    }
    const keys = format === 'json' ? uniqueKeys(columns).map((k) => JSON.stringify(k)) : null

    if (format === 'csv') {
        write(`${columns.map((name) => csvField(String(name))).join(',')}\r\n`)
    } else if (format === 'markdown') {
        write(`| ${columns.map((name) => markdownText(String(name)) || ' ').join(' | ')} |\n`)
        write(`| ${columns.map((_, i) => (isNumericType(types[i]) ? '---:' : '---')).join(' | ')} |\n`)
    } else {
        write('[')
    }

    return {
        add(row) {
            if (format === 'csv') {
                write(`${row.map(csvField).join(',')}\r\n`)
            } else if (format === 'markdown') {
                write(`| ${row.map(markdownValue).join(' | ')} |\n`)
            } else {
                let text = count ? ',\n  {' : '\n  {'
                for (let i = 0; i < keys.length; i++) text += `${i ? ',' : ''}\n    ${keys[i]}: ${jsonValue(row[i])}`
                write(`${text}\n  }`)
            }
            count++
        },
        finish() {
            if (format === 'json') write(count ? '\n]' : ']')
            if (batch.length) pieces.push(batch.join(''))
            batch = []
            return pieces
        },
        get count() {
            return count
        },
    }
}

/** A whole result as one string. */
export function formatResult(format, columns, rows, types = []) {
    const writer = createExportWriter(format, columns, types)
    for (const row of rows) writer.add(row)
    return writer.finish().join('')
}

/**
 * The type shown above a result column, from the storage classes seen in it
 * (a Set or array of 'INTEGER', 'REAL', 'TEXT', 'BLOB', 'NULL'): one class,
 * or several joined with "/", ignoring NULL unless it's all there is.
 */
export function columnTypeLabel(classes) {
    const list = [...classes].filter((c) => c !== 'NULL')
    if (!list.length) return [...classes].includes('NULL') ? 'NULL' : ''
    const order = ['INTEGER', 'REAL', 'TEXT', 'BLOB']
    return list.sort((a, b) => order.indexOf(a) - order.indexOf(b)).join('/')
}
