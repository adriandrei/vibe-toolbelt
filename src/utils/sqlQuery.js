// SQL Playground: helpers around the query text (positions, labels, sample
// queries, the saved query) that don't need the database.

import { identForQuery, quoteLiteral } from './sqlNames.js'

// Longest query kept in localStorage or put in a share link
export const MAX_SAVED_QUERY = 100_000

/** 1-based line number of a character offset. */
export function lineOfOffset(text, offset) {
    let line = 1
    const end = Math.min(offset, text.length)
    for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) line++
    return line
}

/**
 * The offset of the first character from `from` on that isn't white space or
 * part of a comment (-- to the end of the line, or /* … *\/).
 */
export function skipTrivia(text, from = 0) {
    let i = from
    while (i < text.length) {
        const c = text[i]
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v') {
            i++
        } else if (c === '-' && text[i + 1] === '-') {
            const end = text.indexOf('\n', i + 2)
            i = end === -1 ? text.length : end + 1
        } else if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2)
            i = end === -1 ? text.length : end + 2
        } else {
            break
        }
    }
    return i
}

/**
 * Where the statement starting at `from` ends: just after the next semicolon
 * that isn't inside a string, a quoted name or a comment, or the end of the text.
 */
export function statementEnd(text, from = 0) {
    let i = from
    while (i < text.length) {
        const c = text[i]
        if (c === ';') return i + 1
        if (c === "'" || c === '"' || c === '`') {
            // Quotes are escaped by doubling them, so the next one ends it
            const end = text.indexOf(c, i + 1)
            i = end === -1 ? text.length : end + 1
        } else if (c === '[') {
            const end = text.indexOf(']', i + 1)
            i = end === -1 ? text.length : end + 1
        } else if (c === '-' && text[i + 1] === '-') {
            const end = text.indexOf('\n', i + 2)
            i = end === -1 ? text.length : end + 1
        } else if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2)
            i = end === -1 ? text.length : end + 2
        } else {
            i++
        }
    }
    return text.length
}

/** A statement on one line, without leading comments, cut to `max` characters. */
export function statementLabel(sql, max = 100) {
    const text = sql.slice(skipTrivia(sql)).replace(/\s+/g, ' ').trim().replace(/;$/, '').trim()
    return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** A hint for errors that come from typing sqlite3 shell commands (".tables"). */
export function dotCommandHint(sql) {
    if (!/^\.[a-z]/i.test(sql.slice(skipTrivia(sql)))) return ''
    return 'Dot commands such as .tables and .schema belong to the sqlite3 shell. In SQL, list the tables with: SELECT name, sql FROM sqlite_schema;'
}

/** A saved or shared query, if it's usable: a string of reasonable length. */
export function validQuery(value) {
    return typeof value === 'string' && value.length <= MAX_SAVED_QUERY ? value : null
}

const singular = (name) => name.toLowerCase().replace(/ies$/, 'y').replace(/(?:ses|xes)$/, (m) => m.slice(0, -2)).replace(/s$/, '')
const GENERIC = new Set(['id', 'name', 'title', 'created_at', 'updated_at', 'date', 'type', 'value'])

function joinSample(first, tables) {
    const own = new Map(first.columns.map((c) => [c.name.toLowerCase(), c.name]))
    for (const other of tables) {
        if (other === first || other.type !== 'table') continue
        // Same column in both, like customer_id
        const shared = other.columns.find((c) => own.has(c.name.toLowerCase()) && !GENERIC.has(c.name.toLowerCase()))
        if (shared) {
            return `SELECT *\nFROM ${identForQuery(first.name)}\nJOIN ${identForQuery(other.name)} USING (${identForQuery(shared.name)})\nLIMIT 100;`
        }
        // customers.id = orders.customer_id (either way round)
        for (const [a, b] of [[first, other], [other, first]]) {
            const fk = `${singular(b.name)}_id`
            const from = a.columns.find((c) => c.name.toLowerCase() === fk)
            const to = b.columns.find((c) => c.name.toLowerCase() === 'id')
            if (from && to) {
                const ta = identForQuery(a.name)
                const tb = identForQuery(b.name)
                return `SELECT *\nFROM ${ta}\nJOIN ${tb} ON ${tb}.${identForQuery(to.name)} = ${ta}.${identForQuery(from.name)}\nLIMIT 100;`
            }
        }
    }
    return null
}

/**
 * Example queries for the first table (and a join when another table shares
 * a key with it). `tables`: [{ name, type, columns: [{ name, type, json, path }] }].
 * Returns [{ label, sql }].
 */
export function sampleQueries(tables) {
    const first = tables.find((t) => t.type === 'table' && t.columns?.length) || tables.find((t) => t.columns?.length)
    if (!first) return []
    const t = identForQuery(first.name)
    const samples = [
        { label: 'First 100 rows', sql: `SELECT *\nFROM ${t}\nLIMIT 100;` },
        { label: 'Count rows', sql: `SELECT COUNT(*) AS row_count\nFROM ${t};` },
    ]
    const columns = first.columns.filter((c) => !c.hidden)
    const text = columns.find((c) => /TEXT|CHAR|CLOB/i.test(c.type || '') && !c.json && !GENERIC.has(c.name.toLowerCase()))
        || columns.find((c) => /TEXT|CHAR|CLOB/i.test(c.type || '') && !c.json)
    if (text) {
        const col = identForQuery(text.name)
        samples.push({ label: `Group by ${text.name}`, sql: `SELECT ${col}, COUNT(*) AS n\nFROM ${t}\nGROUP BY ${col}\nORDER BY n DESC\nLIMIT 20;` })
    }
    const numeric = columns.find((c) => /INT|REAL|FLOA|DOUB|NUM|DEC/i.test(c.type || '') && c.name.toLowerCase() !== 'id' && !/_id$/i.test(c.name))
    if (numeric) {
        const col = identForQuery(numeric.name)
        samples.push({ label: `Stats for ${numeric.name}`, sql: `SELECT MIN(${col}) AS min, MAX(${col}) AS max, AVG(${col}) AS avg, SUM(${col}) AS sum\nFROM ${t};` })
    }
    // JSON from the first table that has a JSON column
    const jsonTable = [first, ...tables].find((table) => table.columns?.some((c) => c.json && c.path && !c.hidden))
    if (jsonTable) {
        const json = jsonTable.columns.find((c) => c.json && c.path && !c.hidden)
        const col = identForQuery(json.name)
        samples.push({
            label: `JSON in ${json.name}`,
            sql: `SELECT json_extract(${col}, ${quoteLiteral(json.path)}) AS extracted, ${col}\nFROM ${identForQuery(jsonTable.name)}\nLIMIT 100;`,
        })
    }
    const join = joinSample(first, tables)
    if (join) samples.push({ label: 'Join', sql: join })
    return samples
}
