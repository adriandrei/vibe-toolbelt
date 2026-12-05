// SQL Playground's database: SQLite (sql.js, compiled to WebAssembly) in a
// module worker, so imports and long queries never freeze the page.
//
// The page stops work by terminating this worker. It then starts a new one
// and sends back the last snapshot of the database, so every request that
// changes the database returns a fresh `snapshot` (the file's bytes, moved
// to the page, not copied). Nothing is stored anywhere else.
//
// Protocol (src/utils/workerClient.js): { id, type, payload } in;
// { id, ok, result } | { id, ok: false, error } | { id, progress } out.
// Requests run one at a time, in the order they arrive.

import initSqlJs from 'sql.js'
import wasmUrl from 'sql.js/dist/sql-wasm-browser.wasm?url'
import {
    SAMPLE_CHARS, convertRow, createCsvParser, createCsvStats, csvColumns, inspectCsvSample, stripBom, widthNotes,
} from '../utils/sqlCsv.js'
import { MAX_COLUMNS, jsonRowValues, jsonTablePlan, parseJsonRecords } from '../utils/sqlJson.js'
import { createExportWriter, storageClass } from '../utils/sqlExport.js'
import { quoteIdent, tableNameFromFile, uniqueName } from '../utils/sqlNames.js'
import { dotCommandHint, lineOfOffset, skipTrivia, statementEnd, statementLabel } from '../utils/sqlQuery.js'
import { formatBytes } from '../utils/download.js'

const RESULT_PAGE = 1000 // rows sent with a result; "Show more" asks for the next ones
const KEEP_ROWS = 100_000 // rows of one result kept here for "Show more" and exports
const KEEP_BUDGET = 200_000 // rows kept for all the results of a run together
const MAX_RESULTS = 50 // statements with result rows shown per run
const MAX_LISTED = 25 // statements without rows listed one by one per run
const SEND_TEXT = 10_000 // longer text values are sent to the page cut short
const MAX_FILE_BYTES = 250 * 1024 * 1024
const MAX_JSON_BYTES = 100 * 1024 * 1024
const TEXT_CHUNK = 1024 * 1024 // pasted text is parsed in pieces of this size
const PROGRESS_MS = 150

const SQLITE_MAGIC = 'SQLite format 3\u0000'
const JSON_EXTENSIONS = new Set(['json', 'geojson', 'jsonl', 'ndjson'])
const LINES_EXTENSIONS = new Set(['jsonl', 'ndjson'])
const SQLITE_EXTENSIONS = new Set(['sqlite', 'sqlite3', 'db', 'db3', 's3db', 'sl3'])

class UserError extends Error {
    constructor(message) {
        super(message)
        this.name = 'UserError'
    }
}

// The file isn't valid in the encoding it's being read as
class DecodeError extends Error {}

let SQL = null
let db = null
let runSeq = 0
let lastRun = null // { id, results: Map(index -> { sql, columns, types, rows, total }) }

// ------------------------------------------------------------------ engine ---

// When SQLite's .wasm can't be downloaded (e.g. offline before the first use),
// sql.js rejects initSqlJs, which engine() reports to the page, and then also
// throws the same "Aborted(…)" error out of the failed download. Keep that
// duplicate from surfacing in the page as an uncaught error.
const isEngineAbort = (value) => String(value?.message ?? value ?? '').includes('Aborted(')
self.addEventListener('error', (event) => {
    if (isEngineAbort(event.message) || isEngineAbort(event.error)) event.preventDefault()
})
self.addEventListener('unhandledrejection', (event) => {
    if (isEngineAbort(event.reason)) event.preventDefault()
})

let enginePromise = null
function engine() {
    if (!enginePromise) {
        enginePromise = initSqlJs({ locateFile: () => wasmUrl, useOldExtensionFunctions: false })
            .then((module) => {
                SQL = module
                return module
            })
            .catch((error) => {
                enginePromise = null
                throw new Error(`SQLite couldn’t be loaded (${error?.message || error}). Check your connection and try again.`)
            })
    }
    return enginePromise
}

function requireDb() {
    if (!db) throw new Error('The database isn’t open yet.')
    return db
}

function replaceDatabase(next) {
    if (db) db.close()
    db = next
    lastRun = null
}

const extensionOf = (name) => (/\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1] || '').toLowerCase()

function isSqliteFile(bytes) {
    if (bytes.length < 16) return false
    for (let i = 0; i < 16; i++) if (bytes[i] !== SQLITE_MAGIC.charCodeAt(i)) return false
    return true
}

// A database in WAL mode is read like a normal one: its -wal file isn't here anyway
function withoutWal(bytes) {
    if (bytes.length > 19 && (bytes[18] === 2 || bytes[19] === 2)) {
        bytes[18] = 1
        bytes[19] = 1
    }
    return bytes
}

function scalar(sql, params) {
    const result = requireDb().exec(sql, params)
    return result.length ? result[0].values[0][0] : null
}

// Changes whenever a statement inserts, updates or deletes rows, or changes the schema
function fingerprint() {
    const [row] = requireDb().exec(
        'SELECT total_changes(), (SELECT schema_version FROM pragma_schema_version), (SELECT user_version FROM pragma_user_version)'
    )[0].values
    return row.join(':')
}

// True while a transaction started with BEGIN is still open
function inTransaction() {
    try {
        db.run('BEGIN')
    } catch {
        return true
    }
    db.run('ROLLBACK')
    return false
}

// The database file, moved to the page with the result (see transferablesOf)
function snapshot() {
    if (inTransaction()) return null
    let bytes = db.export()
    if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) bytes = bytes.slice()
    return bytes
}

function takenNames() {
    const names = new Set()
    for (const schema of ['main', 'temp']) {
        const table = schema === 'main' ? 'sqlite_schema' : 'sqlite_temp_schema'
        const result = requireDb().exec(`SELECT name FROM ${schema}.${table}`)
        for (const [name] of result[0]?.values || []) names.add(name)
    }
    return names
}

// ------------------------------------------------------------------ schema ---

const NAME_FILTER = "name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"

// A TEXT column holds JSON when its first value (among the first 1,000 rows) is an object or array
function jsonPath(schema, table, column) {
    let value
    try {
        value = scalar(
            `SELECT v FROM (SELECT ${quoteIdent(column)} AS v FROM ${quoteIdent(schema)}.${quoteIdent(table)} LIMIT 1000) WHERE v IS NOT NULL LIMIT 1`
        )
    } catch {
        return null
    }
    if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return null
    try {
        const parsed = JSON.parse(value)
        if (Array.isArray(parsed)) return parsed.length ? '$[0]' : null
        const key = Object.keys(parsed)[0]
        if (key === undefined) return null
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `$.${key}` : `$."${key.replace(/"/g, '\\"')}"`
    } catch {
        return null
    }
}

function readSchema() {
    const d = requireDb()
    const list = d.exec(
        `SELECT schema, name, type FROM pragma_table_list WHERE type != 'shadow' AND ${NAME_FILTER}
         ORDER BY schema != 'main', schema, type = 'view', name COLLATE NOCASE`
    )[0]?.values || []
    return list.map(([schema, name, type]) => {
        const entry = { schema, name, type, rows: null, columns: [], error: null }
        try {
            const columns = d.exec('SELECT name, type, pk, "notnull", hidden FROM pragma_table_xinfo(?, ?)', [name, schema])[0]?.values || []
            entry.columns = columns
                .filter((c) => c[4] !== 1)
                .map(([cname, ctype, pk, notnull, hidden]) => ({ name: cname, type: ctype || '', pk: pk > 0, notnull: notnull === 1, generated: hidden >= 2 }))
            if (type !== 'view') entry.rows = Number(scalar(`SELECT count(*) FROM ${quoteIdent(schema)}.${quoteIdent(name)}`))
            // Not for views: reading one would run its whole query
            const textColumns = type === 'view' ? [] : entry.columns.filter((c) => !c.type || /TEXT|CHAR|CLOB|JSON/i.test(c.type))
            if (textColumns.length <= 50) {
                for (const column of textColumns) {
                    const path = jsonPath(schema, name, column.name)
                    if (path) Object.assign(column, { json: true, path })
                }
            }
        } catch (error) {
            entry.error = error.message
        }
        return entry
    })
}

// --------------------------------------------------------------- reading ---

function throttled(report) {
    let last = 0
    return (value, force = false) => {
        const now = performance.now()
        if (force || now - last >= PROGRESS_MS) {
            last = now
            report(value)
        }
    }
}

async function detectEncoding(file) {
    const head = new Uint8Array(await file.slice(0, 3).arrayBuffer())
    if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le'
    if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be'
    return 'utf-8'
}

// For a file that isn't valid UTF-8: UTF-8 with a few damaged bytes (at least
// as many valid accented letters as bad bytes in its first MB; Windows text
// hardly ever contains valid UTF-8 sequences), or a Windows (ANSI) export
async function fallbackEncoding(file) {
    const text = new TextDecoder('utf-8').decode(new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer()))
    let good = 0
    let bad = 0
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        if (c === 0xfffd) bad++
        else if (c > 127) good++
    }
    return good > 0 && good >= bad ? 'utf-8-lossy' : 'windows-1252'
}

// Text pieces of a file (decoded as it streams) or of a string: { text, done }.
// Encodings: utf-8 (strict: a bad byte throws a DecodeError), utf-8-lossy (bad
// bytes become U+FFFD), windows-1252, utf-16le, utf-16be.
async function* textPieces(source, encoding) {
    if (source.text !== undefined) {
        const text = stripBom(source.text)
        for (let i = 0; i < text.length; i += TEXT_CHUNK) {
            yield { text: text.slice(i, i + TEXT_CHUNK), done: Math.min(i + TEXT_CHUNK, text.length) }
        }
        return
    }
    const decoder = encoding === 'utf-8-lossy' ? new TextDecoder('utf-8') : new TextDecoder(encoding, { fatal: encoding === 'utf-8' })
    const decode = (bytes, stream) => {
        try {
            return decoder.decode(bytes, { stream })
        } catch {
            throw new DecodeError(`The file isn’t valid ${encoding}.`)
        }
    }
    const reader = source.file.stream().getReader()
    let done = 0
    try {
        for (;;) {
            const { value, done: finished } = await reader.read()
            if (finished) break
            done += value.byteLength
            const text = decode(value, true)
            if (text) yield { text, done }
        }
        const tail = decode(undefined, false)
        if (tail) yield { text: tail, done }
    } finally {
        reader.releaseLock()
    }
}

async function sampleText(source, encoding) {
    if (source.text !== undefined) {
        const text = stripBom(source.text)
        return { text: text.slice(0, SAMPLE_CHARS), complete: text.length <= SAMPLE_CHARS }
    }
    const bytes = SAMPLE_CHARS * 2
    const slice = new Uint8Array(await source.file.slice(0, bytes).arrayBuffer())
    // stream: true leaves out a character cut in half at the end
    const text = new TextDecoder(encoding).decode(slice, { stream: source.file.size > bytes })
    return { text, complete: source.file.size <= bytes }
}

async function readAllText(file) {
    const encoding = await detectEncoding(file)
    return new TextDecoder(encoding).decode(await file.arrayBuffer())
}

// ---------------------------------------------------------------- import ---

function createTable(table, columns) {
    const defs = columns.map((c) => (c.type ? `${quoteIdent(c.name)} ${c.type}` : quoteIdent(c.name))).join(', ')
    db.run(`CREATE TABLE ${quoteIdent(table)} (${defs})`)
}

const insertSql = (table, count) => `INSERT INTO ${quoteIdent(table)} VALUES (${new Array(count).fill('?').join(', ')})`

// Runs `work()` in a transaction: all of it is kept, or none. A savepoint
// rather than BEGIN, so it also works inside a transaction the user opened.
async function atomically(work) {
    db.run('SAVEPOINT playground_import')
    try {
        const result = await work()
        db.run('RELEASE playground_import')
        return result
    } catch (error) {
        try {
            db.run('ROLLBACK TO playground_import')
            db.run('RELEASE playground_import')
        } catch {
            // nothing left to undo
        }
        throw error
    }
}

// Creates the table and runs `fill(insertStatement)`, in one transaction
function fillTable(table, columns, fill) {
    return atomically(async () => {
        createTable(table, columns)
        const statement = db.prepare(insertSql(table, columns.length))
        try {
            await fill(statement)
        } finally {
            statement.free()
        }
    })
}

async function csvPass(source, encoding, delimiter, onRows, onProgress) {
    const parser = createCsvParser(delimiter)
    for await (const piece of textPieces(source, encoding)) {
        const rows = parser.push(piece.text)
        if (rows.length) onRows(rows)
        onProgress(piece.done)
    }
    const rows = parser.end()
    if (rows.length) onRows(rows)
    return parser
}

async function importCsv(source, { name, delimiter = 'auto', header = 'auto' }, progress) {
    const total = source.file ? source.file.size : source.text.length
    let encoding = source.file ? await detectEncoding(source.file) : null
    const sample = await sampleText(source, encoding || 'utf-8')
    const forcedTab = delimiter === 'auto' && ['tsv', 'tab'].includes(extensionOf(source.file?.name))
    const chosen = inspectCsvSample(sample.text, { delimiter: forcedTab ? '\t' : delimiter, header, complete: sample.complete })
    const report = throttled(progress)

    // Pass 1: the widest row and each column's type
    const scan = async () => {
        const stats = createCsvStats()
        let headerRow = null
        const parser = await csvPass(source, encoding, chosen.delimiter, (rows) => {
            for (const row of rows) {
                if (chosen.header && headerRow === null) headerRow = row
                else stats.add(row)
            }
        }, (done) => report({ phase: 'scanning', done, total }))
        return { stats, headerRow: headerRow || [], parser }
    }
    let scanned
    try {
        scanned = await scan()
    } catch (error) {
        if (!(error instanceof DecodeError) || encoding !== 'utf-8') throw error
        encoding = await fallbackEncoding(source.file)
        scanned = await scan()
    }
    const { stats, headerRow } = scanned
    if (!stats.rows && !headerRow.length) throw new UserError('There’s nothing to load: the file has no rows.')
    const columns = csvColumns({ header: chosen.header, headerRow, width: stats.width, types: stats.types() })
    if (columns.length > MAX_COLUMNS) {
        throw new UserError(`The data has ${columns.length.toLocaleString('en-US')} columns, and a table can have at most ${MAX_COLUMNS.toLocaleString('en-US')}. Check the delimiter.`)
    }
    const types = columns.map((c) => c.type)
    const table = uniqueName(name, takenNames())

    // Pass 2: insert
    let inserted = 0
    let skipHeader = chosen.header
    await fillTable(table, columns, (statement) => csvPass(source, encoding, chosen.delimiter, (rows) => {
        for (const row of rows) {
            if (skipHeader) {
                skipHeader = false
                continue
            }
            statement.run(convertRow(row, types))
            inserted++
        }
    }, (done) => report({ phase: 'importing', done, total, rows: inserted })))

    const notes = widthNotes({ header: chosen.header, headerWidth: headerRow.length, width: stats.width, minWidth: stats.minWidth, rows: stats.rows })
    if (scanned.parser.unclosedQuote) {
        notes.push(`A quote that starts in row ${scanned.parser.quoteRow.toLocaleString('en-US')} is never closed, so everything after it went into one value. Check the quotes in the file.`)
    }
    if (encoding === 'windows-1252') notes.push('The file isn’t UTF-8, so it was read as Windows-1252 (Western European).')
    if (encoding === 'utf-8-lossy') notes.push('Some bytes in the file aren’t valid UTF-8: they were replaced with �.')
    return { table, rows: inserted, columns, format: 'csv', delimiter: chosen.delimiter, header: chosen.header, notes }
}

async function importJson(source, { name, lines = false }, progress) {
    progress({ phase: 'reading' })
    const text = source.text !== undefined ? source.text : await readAllText(source.file)
    progress({ phase: 'parsing' })
    let parsed
    try {
        parsed = parseJsonRecords(text, { lines })
    } catch (error) {
        throw new UserError(error.message)
    }
    let plan
    try {
        plan = jsonTablePlan(parsed.records)
    } catch (error) {
        throw new UserError(error.message)
    }
    const table = uniqueName(name, takenNames())
    const report = throttled(progress)
    const { records } = parsed
    await fillTable(table, plan.columns, (statement) => {
        for (let i = 0; i < records.length; i++) {
            statement.run(jsonRowValues(records[i], plan))
            if ((i & 1023) === 0) report({ phase: 'importing', done: i, total: records.length, rows: i })
        }
    })
    return { table, rows: records.length, columns: plan.columns, format: parsed.format === 'lines' ? 'jsonl' : 'json', notes: [] }
}

function hasUserObjects() {
    return Number(scalar(`SELECT count(*) FROM sqlite_schema WHERE ${NAME_FILTER}`)) > 0
}

function checkDatabase(candidate, fileName) {
    try {
        candidate.exec('SELECT count(*) FROM sqlite_schema')
    } catch (error) {
        candidate.close()
        throw new UserError(`“${fileName}” can’t be opened: ${error.message}. It may be damaged or encrypted.`)
    }
}

// Opens an SQLite file. Into an empty playground it's opened as it is; next to
// other tables, its tables, indexes, views and triggers are copied in, and
// tables whose names are taken are renamed.
async function openSqlite(bytes, fileName) {
    const incoming = new SQL.Database(withoutWal(bytes))
    checkDatabase(incoming, fileName)
    if (!hasUserObjects()) {
        replaceDatabase(incoming)
        const objects = db.exec(`SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'view') AND ${NAME_FILTER} ORDER BY name COLLATE NOCASE`)[0]?.values || []
        const named = (kind) => objects.filter(([type]) => type === kind).map(([, name]) => name)
        return { mode: 'opened', tables: named('table'), views: named('view'), renamed: [], skipped: [], format: 'sqlite' }
    }

    const alias = `incoming_${Math.random().toString(36).slice(2, 10)}`
    const src = quoteIdent(alias)
    db.run(`ATTACH DATABASE ? AS ${src}`, [`/${incoming.filename}`])
    const renamed = []
    const skipped = []
    const tables = []
    const views = []
    const lower = (names) => new Set([...names].map((n) => n.toLowerCase()))
    try {
        await atomically(() => {
            const taken = takenNames()
            const takenLower = lower(taken)
            const list = () => db.exec(`SELECT type, name, sql FROM ${src}.sqlite_schema WHERE ${NAME_FILTER} ORDER BY rowid`)[0]?.values || []
            const incomingNames = new Set(list().map((o) => o[1]))
            // Tables whose names are taken are renamed in the copy first;
            // SQLite updates the views and triggers that use them
            for (const [type, name] of list()) {
                if (type !== 'table' || !takenLower.has(name.toLowerCase())) continue
                const next = uniqueName(name, [...taken, ...incomingNames])
                db.run(`ALTER TABLE ${src}.${quoteIdent(name)} RENAME TO ${quoteIdent(next)}`)
                incomingNames.add(next)
                renamed.push({ from: name, to: next })
            }
            const objects = list()
            const withoutRowid = new Set((db.exec('SELECT name FROM pragma_table_list WHERE schema = ? AND wr = 1', [alias])[0]?.values || []).map(([n]) => n))
            for (const [type, name, sql] of objects) {
                if (type !== 'table') continue
                if (/^CREATE\s+VIRTUAL\s/i.test(sql)) {
                    skipped.push(`${name} (a virtual table)`)
                    continue
                }
                db.run(sql)
                // Generated columns compute themselves; rowids are kept
                const columns = (db.exec('SELECT name, hidden FROM pragma_table_xinfo(?, ?)', [name, alias])[0]?.values || [])
                    .filter(([, hidden]) => hidden === 0)
                    .map(([column]) => column)
                const keepRowid = !withoutRowid.has(name) && !columns.some((c) => ['rowid', 'oid', '_rowid_'].includes(c.toLowerCase()))
                const names = [...(keepRowid ? ['rowid'] : []), ...columns.map(quoteIdent)].join(', ')
                db.run(`INSERT INTO main.${quoteIdent(name)} (${names}) SELECT ${names} FROM ${src}.${quoteIdent(name)}`)
                tables.push(name)
            }
            const nowTaken = lower(takenNames())
            for (const [type, name, sql] of objects) {
                if (type === 'table' || !sql) continue
                if (nowTaken.has(name.toLowerCase())) {
                    skipped.push(`${name} (a ${type} whose name is taken)`)
                    continue
                }
                try {
                    db.run(sql)
                    if (type === 'view') views.push(name)
                } catch (error) {
                    skipped.push(`${name} (${error.message})`)
                }
            }
        })
    } catch (error) {
        throw new UserError(`“${fileName}” couldn’t be added: ${error.message}`)
    } finally {
        try {
            db.run(`DETACH DATABASE ${src}`)
        } catch {
            // already detached
        }
        incoming.close()
    }
    return { mode: 'merged', tables, views, renamed, skipped, format: 'sqlite' }
}

function checkSize(file, limit) {
    if (file.size > limit) {
        throw new UserError(`“${file.name}” is ${formatBytes(file.size)}. Files up to ${formatBytes(limit)} can be loaded here.`)
    }
}

async function importFile(file, options, progress) {
    const ext = extensionOf(file.name)
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer())
    if (isSqliteFile(head)) {
        checkSize(file, MAX_FILE_BYTES)
        progress({ phase: 'reading' })
        return openSqlite(new Uint8Array(await file.arrayBuffer()), file.name)
    }
    if (SQLITE_EXTENSIONS.has(ext)) throw new UserError(`“${file.name}” isn’t an SQLite database: it doesn’t start like one.`)
    if (!file.size) throw new UserError(`“${file.name}” is empty.`)
    const name = options.name || tableNameFromFile(file.name)
    let json = JSON_EXTENSIONS.has(ext)
    if (!json && !['csv', 'tsv', 'tab', 'psv'].includes(ext)) {
        // Unknown extension: JSON if it starts like JSON
        const start = (await sampleText({ file }, await detectEncoding(file))).text.trimStart()
        json = start.startsWith('[') || start.startsWith('{')
    }
    if (json) {
        checkSize(file, MAX_JSON_BYTES)
        return importJson({ file }, { name, lines: LINES_EXTENSIONS.has(ext) }, progress)
    }
    checkSize(file, MAX_FILE_BYTES)
    return importCsv({ file }, { ...options, name }, progress)
}

function importText(text, options, progress) {
    const name = options.name || 'pasted'
    const start = text.trimStart()
    if (!start) throw new UserError('There’s nothing to load: the text is empty.')
    if (options.format === 'json' || (options.format !== 'csv' && (start.startsWith('[') || start.startsWith('{')))) {
        return importJson({ text }, { name }, progress)
    }
    return importCsv({ text }, { ...options, name }, progress)
}

// ------------------------------------------------------------------- run ---

const CLASS_BITS = { NULL: 1, INTEGER: 2, REAL: 4, TEXT: 8, BLOB: 16 }
const CLASS_ORDER = ['INTEGER', 'REAL', 'TEXT', 'BLOB']

function typeLabel(bits) {
    const names = CLASS_ORDER.filter((c) => bits & CLASS_BITS[c])
    if (names.length) return names.join('/')
    return bits & CLASS_BITS.NULL ? 'NULL' : ''
}

// What the page gets for a value: big text and BLOBs are cut short
function forPage(value) {
    if (value instanceof Uint8Array) {
        return { kind: 'blob', size: value.length, head: value.slice(0, 32) }
    }
    if (typeof value === 'string' && value.length > SEND_TEXT) {
        return { kind: 'text', length: value.length, head: value.slice(0, SEND_TEXT) }
    }
    return value
}

function pageRows(rows) {
    let lossless = true
    const out = rows.map((row) => row.map((value) => {
        const sent = forPage(value)
        if (sent !== value) lossless = false
        return sent
    }))
    return { rows: out, lossless }
}

function describeError(error, sql, statement, start, end) {
    const at = skipTrivia(sql, start)
    const stop = end ?? statementEnd(sql, at)
    const message = error?.message || String(error)
    return {
        message,
        statement,
        start: at < sql.length ? at : start,
        end: Math.max(stop, at),
        line: lineOfOffset(sql, at),
        hint: dotCommandHint(sql.slice(at, stop)),
    }
}

function run({ sql }, { progress }) {
    const d = requireDb()
    const started = performance.now()
    const before = fingerprint()
    const id = ++runSeq
    lastRun = { id, results: new Map() }
    const statements = []
    const others = { count: 0, changes: 0 } // statements without rows past MAX_LISTED
    const report = throttled(progress)
    let budget = KEEP_BUDGET
    let pos = 0
    let index = 0
    let current = null // { start, end } of the statement being stepped
    let error = null

    let shown = 0 // statements with result columns in `statements`
    let listed = 0 // statements without result columns in `statements`
    try {
        for (const stmt of d.iterateStatements(sql)) {
            const text = stmt.getSQL()
            const found = sql.indexOf(text, pos)
            const start = found === -1 ? pos : found
            const end = start + text.length
            pos = end
            index++
            current = { start, end }
            // Say which statement runs, so one that never ends is named (in long
            // scripts, every 100th: a message per statement would slow them down)
            if (index <= 200 || index % 100 === 0) report({ phase: 'running', statement: index, rows: 0 }, true)
            const t0 = performance.now()
            const columns = stmt.getColumnNames()
            if (columns.length) {
                const keep = shown < MAX_RESULTS ? Math.max(RESULT_PAGE, Math.min(KEEP_ROWS, budget)) : 0
                const bits = new Array(columns.length).fill(0)
                const rows = []
                let total = 0
                while (stmt.step()) {
                    const row = stmt.get(null, { useBigInt: true })
                    for (let i = 0; i < row.length; i++) {
                        const value = row[i]
                        bits[i] |= CLASS_BITS[storageClass(value)]
                        if (typeof value === 'bigint' && value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER) row[i] = Number(value)
                    }
                    if (rows.length < keep) rows.push(row)
                    total++
                    if ((total & 1023) === 0) report({ phase: 'running', statement: index, rows: total })
                }
                if (keep) {
                    shown++
                    budget -= rows.length
                    const types = bits.map(typeLabel)
                    lastRun.results.set(index, { sql: text, columns, types, rows, total })
                    const page = pageRows(rows.slice(0, RESULT_PAGE))
                    statements.push({
                        index, start, end, label: statementLabel(text), columns, types, total,
                        kept: rows.length, rows: page.rows, lossless: page.lossless, ms: performance.now() - t0,
                    })
                } else {
                    others.count++
                }
            } else {
                const changesBefore = Number(scalar('SELECT total_changes()'))
                while (stmt.step()) {
                    // statements without result columns return no rows
                }
                const changes = Number(scalar('SELECT total_changes()')) - changesBefore
                if (listed < MAX_LISTED) {
                    listed++
                    statements.push({ index, start, end, label: statementLabel(text), changes, ms: performance.now() - t0 })
                } else {
                    others.count++
                    others.changes += changes
                }
            }
            current = null
        }
    } catch (e) {
        // While stepping, the statement being run failed; otherwise the next one didn't compile
        error = current
            ? describeError(e, sql, index, current.start, current.end)
            : describeError(e, sql, index + 1, pos)
    }

    const changed = fingerprint() !== before
    const transaction = inTransaction()
    return {
        id,
        statements,
        others,
        completed: error && current ? index - 1 : index,
        error,
        ms: performance.now() - started,
        changed,
        inTransaction: transaction,
        snapshot: changed && !transaction ? snapshot() : null,
        schema: changed ? readSchema() : null,
    }
}

function resultOf(runId, index) {
    const result = lastRun?.id === runId ? lastRun.results.get(index) : null
    if (!result) throw new UserError('This result is no longer available. Run the query again.')
    return result
}

// Re-runs a statement without letting it change anything, for exports of
// results bigger than what is kept here
function rerun(sql, onRow) {
    const d = requireDb()
    d.run('PRAGMA query_only = 1')
    let stmt = null
    try {
        stmt = d.prepare(sql)
        while (stmt.step()) {
            const row = stmt.get(null, { useBigInt: true })
            for (let i = 0; i < row.length; i++) {
                if (typeof row[i] === 'bigint' && row[i] >= Number.MIN_SAFE_INTEGER && row[i] <= Number.MAX_SAFE_INTEGER) row[i] = Number(row[i])
            }
            onRow(row)
        }
    } finally {
        stmt?.free()
        d.run('PRAGMA query_only = 0')
    }
}

function exportResult({ runId, index, format }, { progress }) {
    const result = resultOf(runId, index)
    const mime = { csv: 'text/csv;charset=utf-8', json: 'application/json', markdown: 'text/markdown;charset=utf-8' }[format]
    const write = (rows) => {
        const writer = createExportWriter(format, result.columns, result.types)
        rows(writer)
        return { blob: new Blob(writer.finish(), { type: mime }), rows: writer.count }
    }
    if (result.rows.length < result.total) {
        const report = throttled(progress)
        try {
            const out = write((writer) => rerun(result.sql, (row) => {
                writer.add(row)
                if ((writer.count & 4095) === 0) report({ phase: 'exporting', rows: writer.count, total: result.total })
            }))
            // A different count means the data changed since (a later statement of the run)
            if (out.rows === result.total) return { ...out, partial: false }
        } catch {
            // The statement changes data (or fails now): export what was kept
        }
    }
    const out = write((writer) => {
        for (const row of result.rows) writer.add(row)
    })
    return { ...out, partial: out.rows < result.total }
}

// --------------------------------------------------------------- requests ---

const handlers = {
    // Starts the engine with an empty database or the given snapshot
    async open({ bytes } = {}) {
        await engine()
        const data = bytes ? withoutWal(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) : null
        replaceDatabase(data ? new SQL.Database(data) : new SQL.Database())
        return { version: scalar('SELECT sqlite_version()'), schema: readSchema() }
    },

    schema() {
        return { schema: readSchema() }
    },

    async importFile({ file, options = {} }, { progress }) {
        requireDb()
        const result = await importFile(file, options, progress)
        return { ...result, schema: readSchema(), snapshot: snapshot() }
    },

    async importText({ text, options = {} }, { progress }) {
        requireDb()
        const result = await importText(String(text ?? ''), options, progress)
        return { ...result, schema: readSchema(), snapshot: snapshot() }
    },

    run,

    rows({ runId, index, offset, limit = RESULT_PAGE }) {
        const result = resultOf(runId, index)
        const page = pageRows(result.rows.slice(offset, offset + limit))
        return { rows: page.rows, lossless: page.lossless }
    },

    // The whole value of one cell (text or BLOB as hex is cut short on the page)
    value({ runId, index, row, column }) {
        const result = resultOf(runId, index)
        const value = result.rows[row]?.[column]
        if (value === undefined) throw new UserError('This value is no longer available. Run the query again.')
        return { value }
    },

    exportResult,

    exportDatabase() {
        requireDb()
        if (inTransaction()) throw new UserError('A transaction is still open. Run COMMIT (or ROLLBACK) first, then download the database.')
        return { bytes: snapshot() }
    },

    rename({ schema = 'main', from, to }) {
        requireDb().run(`ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(from)} RENAME TO ${quoteIdent(to)}`)
        return { schema: readSchema(), snapshot: snapshot() }
    },

    drop({ schema = 'main', name, type }) {
        requireDb().run(`DROP ${type === 'view' ? 'VIEW' : 'TABLE'} ${quoteIdent(schema)}.${quoteIdent(name)}`)
        return { schema: readSchema(), snapshot: snapshot() }
    },

    clear() {
        requireDb()
        replaceDatabase(new SQL.Database())
        return { schema: [] }
    },
}

// Buffers to move to the page instead of copying them
function transferablesOf(result) {
    const list = []
    for (const key of ['snapshot', 'bytes']) {
        const value = result?.[key]
        if (value instanceof Uint8Array) list.push(value.buffer)
    }
    return list
}

let queue = Promise.resolve()
self.onmessage = (event) => {
    const { id, type, payload } = event.data || {}
    queue = queue.then(async () => {
        const handler = handlers[type]
        if (!handler) {
            self.postMessage({ id, ok: false, error: { message: `Unknown request: ${type}` } })
            return
        }
        try {
            const result = await handler(payload || {}, { progress: (value) => self.postMessage({ id, progress: value }) })
            self.postMessage({ id, ok: true, result }, transferablesOf(result))
        } catch (error) {
            self.postMessage({ id, ok: false, error: { message: error?.message || String(error), name: error?.name } })
        }
    })
}
