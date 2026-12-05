// GraphQL helpers for the API Tester: the operations in a document, the
// request body, the standard introspection query and the schema explorer's
// tree, inserting a field into a query, and reading responses (the exact text
// of `data`, error paths and locations).

import { prettyJson } from './realtime'

// ---------------------------------------------------------------- lexer ---

const PUNCTUATORS = new Set(['!', '$', '&', '(', ')', ':', '=', '@', '[', ']', '{', '|', '}'])
const NAME_START = /[_A-Za-z]/
const NAME_CHAR = /[_0-9A-Za-z]/
const isIgnored = (code) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2c || code === 0xfeff

/**
 * Splits a GraphQL document into name, punctuator, string and number tokens
 * ({ kind, value?, start, end }), skipping whitespace, commas and # comments.
 * Strings and block strings are whole tokens, so braces inside them don't
 * count. Lenient: unknown characters are skipped and an unterminated string
 * runs to the end of its line (or, for a block string, of the document).
 */
export function tokenizeGraphql(source) {
    const s = String(source ?? '')
    const tokens = []
    let i = 0
    while (i < s.length) {
        const c = s[i]
        if (c === '#') {
            while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++
        } else if (isIgnored(s.charCodeAt(i))) {
            i++
        } else if (c === '"') {
            const start = i
            if (s.startsWith('"""', i)) {
                i += 3
                while (i < s.length && !s.startsWith('"""', i)) i += s.startsWith('\\"""', i) ? 4 : 1
                i = Math.min(i + 3, s.length)
            } else {
                i++
                while (i < s.length && s[i] !== '"' && s[i] !== '\n' && s[i] !== '\r') i += s[i] === '\\' ? 2 : 1
                if (s[i] === '"') i++
            }
            tokens.push({ kind: 'string', start, end: i })
        } else if (NAME_START.test(c)) {
            const start = i
            while (i < s.length && NAME_CHAR.test(s[i])) i++
            tokens.push({ kind: 'name', value: s.slice(start, i), start, end: i })
        } else if (s.startsWith('...', i)) {
            tokens.push({ kind: 'punct', value: '...', start: i, end: i + 3 })
            i += 3
        } else if (PUNCTUATORS.has(c)) {
            tokens.push({ kind: 'punct', value: c, start: i, end: i + 1 })
            i++
        } else if (c === '-' || (c >= '0' && c <= '9')) {
            const start = i++
            while (i < s.length && /[0-9.eE+-]/.test(s[i])) i++
            tokens.push({ kind: 'number', start, end: i })
        } else {
            i++
        }
    }
    return tokens
}

// ----------------------------------------------------------- operations ---

const OPERATION_TYPES = new Set(['query', 'mutation', 'subscription'])

/**
 * The operations in a document, in order: { type, name (null when
 * anonymous), start, end } with character offsets. Fragments are skipped.
 */
export function findOperations(source) {
    const tokens = tokenizeGraphql(source)
    const ops = []
    const isPunct = (token, value) => token?.kind === 'punct' && token.value === value
    let i = 0
    // Moves past the balanced { } or ( ) group that starts at tokens[i]
    const skipGroup = () => {
        const open = tokens[i].value
        const close = open === '{' ? '}' : ')'
        let depth = 0
        for (; i < tokens.length; i++) {
            if (isPunct(tokens[i], open)) depth++
            else if (isPunct(tokens[i], close) && --depth === 0) {
                i++
                return
            }
        }
    }
    while (i < tokens.length) {
        const token = tokens[i]
        if (isPunct(token, '{')) {
            skipGroup()
            ops.push({ type: 'query', name: null, start: token.start, end: tokens[i - 1].end })
        } else if (token.kind === 'name' && OPERATION_TYPES.has(token.value)) {
            const op = { type: token.value, name: null, start: token.start, end: token.end }
            i++
            if (tokens[i]?.kind === 'name') op.name = tokens[i++].value
            // Variable definitions and directives come before the selection set
            while (i < tokens.length && !isPunct(tokens[i], '{')) {
                if (isPunct(tokens[i], '(')) skipGroup()
                else i++
            }
            if (i < tokens.length) skipGroup()
            op.end = tokens[i - 1].end
            ops.push(op)
        } else if (token.kind === 'name' && token.value === 'fragment') {
            i++
            while (i < tokens.length && !isPunct(tokens[i], '{')) i++
            if (i < tokens.length) skipGroup()
        } else {
            i++
        }
    }
    return ops
}

/** "query GetUser", "mutation (anonymous)" */
export const operationLabel = (op) => `${op.type} ${op.name ?? '(anonymous)'}`

/**
 * Which operation to run, following the GraphQL rules: a lone operation runs
 * (named or not); with several, all must have unique names and one must be
 * chosen. Returns { operation, operationName } (null for an anonymous one) or
 * { error }.
 */
export function chooseOperation(ops, selectedName) {
    if (!ops.length) return { error: 'The query has no operation. Write one, such as { __typename } or query Name { … }.' }
    if (ops.length === 1) return { operation: ops[0], operationName: ops[0].name }
    if (ops.some(op => !op.name)) return { error: 'A document with several operations has to name each of them: an anonymous one can only stand alone.' }
    const names = ops.map(op => op.name)
    const repeated = names.find((name, i) => names.indexOf(name) !== i)
    if (repeated) return { error: `Each operation needs its own name, and “${repeated}” is used twice.` }
    const operation = ops.find(op => op.name === selectedName)
    if (!operation) return { error: 'This document has several operations: choose the one to run.' }
    return { operation, operationName: operation.name }
}

// -------------------------------------------------------------- request ---

/**
 * Checks the variables: empty, null or a JSON object. Returns { json }, the
 * text to put in the request body as written (so big numbers stay exact), or
 * { error }.
 */
export function readVariables(text) {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) return { json: 'null' }
    let value
    try {
        value = JSON.parse(trimmed)
    } catch (error) {
        return { error: `The variables aren’t valid JSON: ${error.message}` }
    }
    if (value === null) return { json: 'null' }
    if (typeof value !== 'object' || Array.isArray(value)) return { error: 'The variables must be a JSON object, such as {"id": 1}.' }
    return { json: trimmed }
}

/** The JSON request body { query, variables, operationName }, with the variables text kept as written. */
export function graphqlBody(query, variablesJson, operationName) {
    return `{"query":${JSON.stringify(String(query))},"variables":${variablesJson},"operationName":${JSON.stringify(operationName ?? null)}}`
}

// The standard introspection query (as graphql-js's getIntrospectionQuery()
// writes it), with descriptions and deprecated fields
const TYPE_REF_DEPTH = 7
const typeRef = (depth) => (depth === 0 ? 'kind name' : `kind name ofType { ${typeRef(depth - 1)} }`)

export const INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types { ...FullType }
    directives { name description locations args { ...InputValue } }
  }
}

fragment FullType on __Type {
  kind
  name
  description
  fields(includeDeprecated: true) {
    name
    description
    args { ...InputValue }
    type { ...TypeRef }
    isDeprecated
    deprecationReason
  }
  inputFields { ...InputValue }
  interfaces { ...TypeRef }
  enumValues(includeDeprecated: true) { name description isDeprecated deprecationReason }
  possibleTypes { ...TypeRef }
}

fragment InputValue on __InputValue {
  name
  description
  type { ...TypeRef }
  defaultValue
}

fragment TypeRef on __Type {
  ${typeRef(TYPE_REF_DEPTH)}
}
`

// --------------------------------------------------------------- schema ---

/** "[ID!]!" from an introspection type reference. */
export function typeRefToString(ref) {
    if (!ref) return '?'
    if (ref.kind === 'NON_NULL') return `${typeRefToString(ref.ofType)}!`
    if (ref.kind === 'LIST') return `[${typeRefToString(ref.ofType)}]`
    return ref.name ?? '?'
}

/** The named type inside list and non-null wrappers ("User" for [User!]!). */
export function namedTypeOf(ref) {
    let current = ref
    while (current && (current.kind === 'NON_NULL' || current.kind === 'LIST')) current = current.ofType
    return current?.name ?? null
}

const inputValue = (v) => ({
    name: String(v?.name ?? ''),
    description: v?.description ?? '',
    type: typeRefToString(v?.type),
    namedType: namedTypeOf(v?.type),
    defaultValue: v?.defaultValue ?? null,
    required: v?.type?.kind === 'NON_NULL' && (v?.defaultValue === null || v?.defaultValue === undefined),
})

/**
 * Turns an introspection result ({ data: { __schema } } or { __schema }) into
 * the explorer's tree: { roots: { query, mutation, subscription }, types },
 * root types first and then the others by name, without the introspection
 * types (__Type and the like). Returns { schema } or { error }.
 */
export function schemaFromIntrospection(result) {
    const raw = result?.data?.__schema ?? result?.__schema
    if (!raw || !Array.isArray(raw.types)) {
        return { error: 'The response has no __schema, so introspection may be turned off on this server.' }
    }
    const roots = {
        query: raw.queryType?.name ?? null,
        mutation: raw.mutationType?.name ?? null,
        subscription: raw.subscriptionType?.name ?? null,
    }
    const types = raw.types
        .filter(t => t && typeof t.name === 'string' && !t.name.startsWith('__'))
        .map(t => ({
            kind: t.kind,
            name: t.name,
            description: t.description ?? '',
            fields: (t.fields ?? []).map(f => ({
                name: String(f.name),
                description: f.description ?? '',
                type: typeRefToString(f.type),
                namedType: namedTypeOf(f.type),
                args: (f.args ?? []).map(inputValue),
                deprecated: Boolean(f.isDeprecated),
                deprecationReason: f.deprecationReason ?? '',
            })),
            inputFields: (t.inputFields ?? []).map(inputValue),
            enumValues: (t.enumValues ?? []).map(v => ({
                name: String(v.name),
                description: v.description ?? '',
                deprecated: Boolean(v.isDeprecated),
                deprecationReason: v.deprecationReason ?? '',
            })),
            interfaces: (t.interfaces ?? []).map(namedTypeOf).filter(Boolean),
            possibleTypes: (t.possibleTypes ?? []).map(namedTypeOf).filter(Boolean),
        }))
    const rootOrder = [roots.query, roots.mutation, roots.subscription]
    const rank = (name) => {
        const at = rootOrder.indexOf(name)
        return at === -1 ? rootOrder.length : at
    }
    types.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
    return { schema: { roots, types } }
}

/** 'query', 'mutation' or 'subscription' when `typeName` is that root type, else null. */
export function rootOperationOf(schema, typeName) {
    for (const op of ['query', 'mutation', 'subscription']) {
        if (schema?.roots?.[op] && schema.roots[op] === typeName) return op
    }
    return null
}

/**
 * Types and fields matching a search, for the explorer: each type whose name
 * or description matches comes with all its fields; other types come with
 * only the fields (or enum values) whose name or description matches.
 */
export function searchSchema(schema, query) {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return schema.types.map(type => ({ type, fields: null }))
    const hit = (item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q)
    const out = []
    for (const type of schema.types) {
        if (hit(type)) {
            out.push({ type, fields: null })
            continue
        }
        const fields = [...type.fields, ...type.inputFields, ...type.enumValues].filter(hit)
        if (fields.length) out.push({ type, fields: new Set(fields.map(f => f.name)) })
    }
    return out
}

// ------------------------------------------------------------- inserting ---

const COMPOSITE = new Set(['OBJECT', 'INTERFACE', 'UNION'])

// A value that parses, to be replaced: "" for strings and IDs, 0 for numbers,
// false, the first enum value, [] for lists and {} for input objects
function placeholder(arg, typesByName) {
    if (arg.type.startsWith('[')) return '[]'
    const type = typesByName.get(arg.namedType)
    if (arg.namedType === 'Int' || arg.namedType === 'Float') return '0'
    if (arg.namedType === 'Boolean') return 'false'
    if (type?.kind === 'ENUM' && type.enumValues.length) return type.enumValues[0].name
    if (type?.kind === 'INPUT_OBJECT') return '{}'
    return '""'
}

/**
 * The text clicking a field in the explorer inserts: the field, its required
 * arguments with placeholder values, and an empty selection set when it
 * returns an object, interface or union. `selection` is what to select next:
 * the first placeholder (inside the quotes of ""), or the empty line in the
 * selection set, or the end.
 */
export function fieldSnippet(field, typesByName, indent = '') {
    const required = field.args.filter(a => a.required)
    let text = field.name
    let selection = null
    if (required.length) {
        text += '('
        required.forEach((arg, i) => {
            if (i) text += ', '
            text += `${arg.name}: `
            const value = placeholder(arg, typesByName)
            if (!selection) selection = value === '""' ? [text.length + 1, text.length + 1] : [text.length, text.length + value.length]
            text += value
        })
        text += ')'
    }
    if (COMPOSITE.has(typesByName.get(field.namedType)?.kind)) {
        text += ` {\n${indent}  `
        selection ??= [text.length, text.length]
        text += `\n${indent}}`
    }
    return { text, selection: selection ?? [text.length, text.length] }
}

/**
 * Inserts `field` (a field of the type `parentName`) into `query` in place of
 * the selection [start, end]. A field of a root type gets a whole operation
 * around it when the caret isn't inside one (or the editor is empty).
 * Returns { text, selection }.
 */
export function insertField(query, start, end, field, parentName, schema, typesByName) {
    const op = rootOperationOf(schema, parentName)
    const insideOperation = findOperations(query).some(o => start > o.start && start < o.end)
    if (op && !insideOperation) {
        // A new operation, on its own between blank lines
        const before = query.slice(0, start)
        const after = query.slice(end)
        const lead = before.trim() ? (before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n') : ''
        const trail = after.trim() ? (after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n') : ''
        const opening = `${lead}${op} {\n  `
        const snippet = fieldSnippet(field, typesByName, '  ')
        const text = `${before}${opening}${snippet.text}\n}${trail}${after}`
        const offset = before.length + opening.length
        return { text, selection: snippet.selection.map(n => n + offset) }
    }
    const lineStart = query.lastIndexOf('\n', start - 1) + 1
    const indent = /^[ \t]*/.exec(query.slice(lineStart, start))[0]
    // Right after another field or value, the new field starts its own line
    const previous = query[start - 1]
    const lead = previous !== undefined && !/[\s{(]/.test(previous) ? `\n${indent}` : ''
    const snippet = fieldSnippet(field, typesByName, indent)
    return {
        text: query.slice(0, start) + lead + snippet.text + query.slice(end),
        selection: snippet.selection.map(n => n + start + lead.length),
    }
}

// ------------------------------------------------------------- responses ---

/**
 * The exact text of a top-level member's value in a JSON object, such as
 * "data" in a GraphQL response, so it can be shown without JSON.parse
 * rounding big numbers. Null when the text isn't an object or lacks the key.
 */
export function jsonMemberText(text, key) {
    const s = String(text ?? '')
    let i = 0
    const skipSpace = () => {
        while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++
    }
    const skipString = () => {
        i++
        while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1
        i++
    }
    const skipValue = () => {
        if (s[i] === '"') {
            skipString()
            return
        }
        if (s[i] === '{' || s[i] === '[') {
            let depth = 0
            while (i < s.length) {
                const c = s[i]
                if (c === '"') {
                    skipString()
                    continue
                }
                if (c === '{' || c === '[') depth++
                else if ((c === '}' || c === ']') && --depth === 0) {
                    i++
                    return
                }
                i++
            }
            return
        }
        while (i < s.length && !',}] \t\n\r'.includes(s[i])) i++
    }
    skipSpace()
    if (s[i] !== '{') return null
    i++
    for (;;) {
        skipSpace()
        if (s[i] !== '"') return null
        const keyStart = i
        skipString()
        let name
        try {
            name = JSON.parse(s.slice(keyStart, i))
        } catch {
            return null
        }
        skipSpace()
        if (s[i] !== ':') return null
        i++
        skipSpace()
        const valueStart = i
        skipValue()
        if (name === key) return s.slice(valueStart, i)
        skipSpace()
        if (s[i] !== ',') return null
        i++
    }
}

/**
 * A response body, ready to show: { json (the parsed object, or null),
 * parseError, dataText and extensionsText (the exact text of those members,
 * or null when absent), errors (readGraphqlErrors), prettyText (the whole
 * body re-indented, or null when it isn't JSON) }.
 */
export function readGraphqlResponse(text, contentType = '') {
    const body = String(text ?? '').trim()
    let parsed = null
    let parseError = null
    if (body && (/json/i.test(contentType) || /^[[{]/.test(body))) {
        try {
            parsed = JSON.parse(body)
        } catch (error) {
            parseError = error.message
        }
    }
    const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    return {
        json: isObject ? parsed : null,
        parseError,
        dataText: isObject && Object.hasOwn(parsed, 'data') ? jsonMemberText(body, 'data') : null,
        extensionsText: isObject && Object.hasOwn(parsed, 'extensions') ? jsonMemberText(body, 'extensions') : null,
        errors: isObject ? readGraphqlErrors(parsed.errors) : [],
        prettyText: parsed !== null && typeof parsed === 'object' ? prettyJson(body) : null,
    }
}

/** "user.posts[0].title" from an error's path. */
export function formatErrorPath(path) {
    if (!Array.isArray(path)) return ''
    return path.map((part, i) => (typeof part === 'number' ? `[${part}]` : `${i ? '.' : ''}${part}`)).join('')
}

/** A response's errors, ready to show: { message, path, locations, extensions }. */
export function readGraphqlErrors(errors) {
    if (!Array.isArray(errors)) return []
    return errors.map(error => ({
        message: typeof error?.message === 'string' && error.message ? error.message : JSON.stringify(error),
        path: formatErrorPath(error?.path),
        locations: Array.isArray(error?.locations)
            ? error.locations.filter(l => Number.isInteger(l?.line) && Number.isInteger(l?.column) && l.line > 0 && l.column > 0)
            : [],
        extensions: error?.extensions && typeof error.extensions === 'object' ? error.extensions : null,
    }))
}

// ---------------------------------------------------------- subscriptions ---

/** The WebSocket subprotocol of GraphQL subscriptions (the graphql-ws library's protocol). */
export const GRAPHQL_WS_PROTOCOL = 'graphql-transport-ws'

const GRAPHQL_WS_CLOSE = {
    4400: 'Bad request: the server couldn’t read a message.',
    4401: 'Unauthorized: a subscription was sent before the connection was acknowledged.',
    4403: 'Forbidden: the server refused the connection, often for missing credentials in the connection payload.',
    4406: 'Subprotocol not acceptable: the server doesn’t speak graphql-transport-ws.',
    4408: 'Connection initialisation timeout: the connection wasn’t acknowledged in time.',
    4409: 'A subscriber with this id already exists.',
    4429: 'Too many initialisation requests.',
    4500: 'Internal server error.',
}

/** What a graphql-transport-ws close code means, or null for other codes. */
export const graphqlWsCloseText = (code) => GRAPHQL_WS_CLOSE[code] ?? null

/**
 * The first message of a subscription connection, with an optional payload
 * (a JSON object, kept as written). Returns { text } or { error }.
 */
export function connectionInitMessage(payloadText) {
    const trimmed = String(payloadText ?? '').trim()
    if (!trimmed) return { text: '{"type":"connection_init"}' }
    let value
    try {
        value = JSON.parse(trimmed)
    } catch (error) {
        return { error: `The connection payload isn’t valid JSON: ${error.message}` }
    }
    if (value === null) return { text: '{"type":"connection_init"}' }
    if (typeof value !== 'object' || Array.isArray(value)) return { error: 'The connection payload must be a JSON object, such as {"token": "abc"}.' }
    return { text: `{"type":"connection_init","payload":${trimmed}}` }
}

/** A subscribe message for operation `id`, with the request body as its payload. */
export const subscribeMessage = (id, body) => `{"id":${JSON.stringify(String(id))},"type":"subscribe","payload":${body}}`

/** The character offset of a 1-based line and column (GraphQL counts \r\n, \n and \r as line breaks). */
export function offsetOf(text, line, column) {
    let offset = 0
    for (let current = 1; current < line; current++) {
        const lf = text.indexOf('\n', offset)
        const cr = text.indexOf('\r', offset)
        if (lf === -1 && cr === -1) return text.length
        if (cr !== -1 && (lf === -1 || cr < lf)) offset = text[cr + 1] === '\n' ? cr + 2 : cr + 1
        else offset = lf + 1
    }
    let lineEnd = text.length
    for (const c of ['\n', '\r']) {
        const at = text.indexOf(c, offset)
        if (at !== -1 && at < lineEnd) lineEnd = at
    }
    return Math.min(offset + column - 1, lineEnd)
}
