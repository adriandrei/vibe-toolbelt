// JSON for the SQL Playground: an array of objects, JSON Lines (NDJSON) or a
// single object becomes a table. Keys become columns (all keys of all
// objects, in the order they first appear); nested objects and arrays are
// stored as JSON text, so json_extract() and json_each() work on them.

import { uniqueColumnNames } from './sqlNames.js'
import { stripBom } from './sqlCsv.js'

// SQLite's default limit on columns per table
export const MAX_COLUMNS = 2000

export class JsonDataError extends Error {
    constructor(message) {
        super(message)
        this.name = 'JsonDataError'
    }
}

const describe = (value) => {
    if (value === null) return 'null'
    if (typeof value === 'string') return 'a string'
    if (typeof value === 'number') return 'a number'
    if (typeof value === 'boolean') return 'a boolean'
    return `a ${typeof value}`
}

function jsonLines(source) {
    const records = []
    const lines = source.split(/\r\n|\r|\n/)
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim()
        if (!line) continue
        try {
            records.push(JSON.parse(line))
        } catch (error) {
            throw new JsonDataError(`Line ${i + 1} isn’t valid JSON: ${error.message}`)
        }
    }
    if (!records.length) throw new JsonDataError('There’s nothing to load: the input has no JSON values.')
    return { records, format: 'lines' }
}

/**
 * Reads JSON text as records:
 *  - an array: one record per item
 *  - an object: one record
 *  - one JSON value per line (JSON Lines, NDJSON): one record per line
 * `lines: true` reads it as JSON Lines straight away (.jsonl, .ndjson files).
 * Returns { records, format: 'array' | 'object' | 'lines' }.
 */
export function parseJsonRecords(text, { lines = false } = {}) {
    const source = stripBom(String(text ?? ''))
    if (!source.trim()) throw new JsonDataError('There’s nothing to load: the input is empty.')
    if (lines) return jsonLines(source)
    let value
    try {
        value = JSON.parse(source)
    } catch (error) {
        // Not one document. JSON Lines if the first line is a JSON value by itself.
        const trimmed = source.trim()
        const first = trimmed.split(/\r\n|\r|\n/, 1)[0].trim()
        let firstLineIsJson = false
        if (first !== trimmed) {
            try {
                JSON.parse(first)
                firstLineIsJson = true
            } catch {
                // not JSON Lines either: report the original error
            }
        }
        if (firstLineIsJson) return jsonLines(source)
        throw new JsonDataError(`This isn’t valid JSON: ${error.message}`)
    }
    if (Array.isArray(value)) {
        if (!value.length) throw new JsonDataError('The JSON array is empty, so there are no rows to load.')
        return { records: value, format: 'array' }
    }
    if (value !== null && typeof value === 'object') return { records: [value], format: 'object' }
    throw new JsonDataError(`The JSON is ${describe(value)}. Load an array of objects, a single object, or JSON Lines (one object per line).`)
}

// Value classes, combined as bits per column
const J_INTEGER = 1
const J_REAL = 2
const J_TEXT = 4
const J_JSON = 8
const J_BOOLEAN = 16

function classOf(value) {
    if (value === null || value === undefined) return 0
    switch (typeof value) {
        case 'number':
            return Number.isInteger(value) ? J_INTEGER : J_REAL
        case 'boolean':
            return J_BOOLEAN
        case 'object':
            return J_JSON
        default:
            return J_TEXT
    }
}

function typeOf(bits) {
    if (bits & (J_TEXT | J_JSON)) return 'TEXT'
    if (bits & J_REAL) return 'REAL'
    if (bits & (J_INTEGER | J_BOOLEAN)) return 'INTEGER'
    return 'TEXT'
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// A JSON path to show in example queries: $.key or $[0]
function examplePath(value) {
    if (Array.isArray(value)) return value.length ? '$[0]' : null
    const key = Object.keys(value)[0]
    if (key === undefined) return null
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `$.${key}` : `$."${key.replace(/"/g, '\\"')}"`
}

/**
 * The table for some records. When every record is an object (or null):
 * shape 'objects', one column per key. Otherwise shape 'values', one column
 * named "value". Each column: { name, key, type, json, path }, where `json`
 * says it holds objects or arrays (stored as JSON text) and `path` is an
 * example JSON path into them.
 */
export function jsonTablePlan(records) {
    if (!records.every((r) => r === null || isRecord(r))) {
        let bits = 0
        let sample = null
        for (const r of records) {
            bits |= classOf(r)
            if (sample === null && r !== null && typeof r === 'object') sample = r
        }
        return {
            shape: 'values',
            columns: [{ name: 'value', key: null, type: typeOf(bits), json: Boolean(bits & J_JSON), path: sample ? examplePath(sample) : null }],
        }
    }
    const keys = []
    const index = new Map()
    const bits = []
    const samples = []
    for (const record of records) {
        if (!record) continue
        for (const key of Object.keys(record)) {
            let i = index.get(key)
            if (i === undefined) {
                i = keys.length
                index.set(key, i)
                keys.push(key)
                bits.push(0)
                samples.push(null)
            }
            const value = record[key]
            bits[i] |= classOf(value)
            if (samples[i] === null && value !== null && typeof value === 'object') samples[i] = value
        }
    }
    if (!keys.length) throw new JsonDataError('The objects have no keys, so there are no columns to make.')
    if (keys.length > MAX_COLUMNS) {
        throw new JsonDataError(`The objects have ${keys.length.toLocaleString('en-US')} different keys, and a table can have at most ${MAX_COLUMNS.toLocaleString('en-US')} columns. Objects used as maps (keyed by ID) fit better as rows: convert them to an array first.`)
    }
    const names = uniqueColumnNames(keys)
    return {
        shape: 'objects',
        columns: keys.map((key, i) => ({
            name: names[i],
            key,
            type: typeOf(bits[i]),
            json: Boolean(bits[i] & J_JSON),
            path: samples[i] ? examplePath(samples[i]) : null,
        })),
    }
}

/**
 * A JSON value as stored in a column: objects and arrays as JSON text,
 * booleans as 1 and 0 (as SQLite's JSON functions do; "true"/"false" in a
 * text column), numbers and strings as they are.
 */
export function jsonCellValue(value, type) {
    if (value === null || value === undefined) return null
    if (typeof value === 'object') return JSON.stringify(value)
    if (typeof value === 'boolean') return type === 'TEXT' ? String(value) : value ? 1 : 0
    if (typeof value === 'number') return type === 'TEXT' ? String(value) : value
    return String(value)
}

/** The values of one record, in the plan's column order. */
export function jsonRowValues(record, plan) {
    if (plan.shape === 'values') return [jsonCellValue(record, plan.columns[0].type)]
    return plan.columns.map((column) => (
        record !== null && Object.hasOwn(record, column.key) ? jsonCellValue(record[column.key], column.type) : null
    ))
}
