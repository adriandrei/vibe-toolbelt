// SQL Playground: names for tables and columns, and quoting them in SQL.

// SQLite's keywords (https://sqlite.org/lang_keywords.html). A table named
// like one ("order", "group") must be quoted in every query, so names made
// from file names avoid them.
export const SQL_KEYWORDS = new Set(`ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT
BEFORE BEGIN BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS
CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC
DETACH DISTINCT DO DROP EACH ELSE END ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FILTER FIRST
FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED
INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN KEY LAST LEFT LIKE LIMIT MATCH MATERIALIZED
NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER OTHERS OUTER OVER PARTITION PLAN PRAGMA
PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP REINDEX RELEASE RENAME REPLACE RESTRICT
RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN TIES TO TRANSACTION
TRIGGER UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT`.split(/\s+/))

export const MAX_NAME_LENGTH = 64

const DATA_EXTENSIONS = /\.(?:csv|tsv|tab|psv|txt|json|jsonl|ndjson|geojson|sqlite3?|db3?|s3db|sl3)$/i

/**
 * A table name from a file name: lower case, letters, digits and underscores,
 * never a keyword or a reserved "sqlite_" name.
 *   "Sales Report (2024).csv" -> "sales_report_2024", "order.json" -> "order_data"
 */
export function tableNameFromFile(fileName) {
    const base = String(fileName ?? '').replace(/^.*[\\/]/, '').replace(DATA_EXTENSIONS, '')
    let name = base
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_]+/gu, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
    if (!name) name = 'data'
    if (/^\p{N}/u.test(name)) name = `t_${name}`
    if (name.startsWith('sqlite_')) name = `t_${name}`
    if (SQL_KEYWORDS.has(name.toUpperCase())) name = `${name}_data`
    if (name.length > MAX_NAME_LENGTH) name = name.slice(0, MAX_NAME_LENGTH).replace(/_+$/, '')
    return name
}

/**
 * `base`, or `base_2`, `base_3`… if that's taken. SQLite compares names
 * without regard to (ASCII) case, so "Orders" clashes with "orders".
 */
export function uniqueName(base, taken) {
    const lower = new Set(Array.from(taken || [], (n) => String(n).toLowerCase()))
    if (!lower.has(base.toLowerCase())) return base
    for (let i = 2; ; i++) {
        const candidate = `${base}_${i}`
        if (!lower.has(candidate.toLowerCase())) return candidate
    }
}

/**
 * Column names for a table: the header cells, trimmed, with blank ones named
 * column_N and repeats numbered ("name", "name_2"). `width` can be larger than
 * the header when rows have extra fields.
 */
export function uniqueColumnNames(header, width = header.length) {
    const names = []
    const seen = new Set()
    for (let i = 0; i < width; i++) {
        const raw = i < header.length && header[i] !== null && header[i] !== undefined ? String(header[i]) : ''
        const base = raw.replace(/\s+/g, ' ').trim() || `column_${i + 1}`
        let candidate = base
        for (let n = 2; seen.has(candidate.toLowerCase()); n++) candidate = `${base}_${n}`
        seen.add(candidate.toLowerCase())
        names.push(candidate)
    }
    return names
}

/** "my table" -> "\"my table\"" (always quoted: safe for any name). */
export function quoteIdent(name) {
    return `"${String(name).replace(/"/g, '""')}"`
}

/** SQL string literal: it's -> 'it''s' */
export function quoteLiteral(text) {
    return `'${String(text).replace(/'/g, "''")}'`
}

/** True when a name can be written in a query without quotes. */
export function isPlainIdentifier(name) {
    return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && !SQL_KEYWORDS.has(name.toUpperCase())
}

/** A name as a person would type it in a query: bare when possible, else quoted. */
export function identForQuery(name) {
    return isPlainIdentifier(name) ? name : quoteIdent(name)
}

/**
 * Checks a new table name typed by the user. Returns an error message, or ''
 * when it's usable. `taken` holds the other tables' names.
 */
export function validateTableName(name, taken) {
    const trimmed = String(name ?? '').trim()
    if (!trimmed) return 'Enter a name.'
    if (trimmed.length > 128) return 'Use at most 128 characters.'
    if (/^sqlite_/i.test(trimmed)) return 'Names starting with “sqlite_” are reserved by SQLite.'
    const lower = trimmed.toLowerCase()
    if (Array.from(taken || []).some((n) => String(n).toLowerCase() === lower)) return `There’s already a table or view named “${trimmed}”.`
    return ''
}
