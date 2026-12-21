// Reads API descriptions for the API Tester's Import dialog: OpenAPI 3.x and
// Swagger 2.0 (JSON or YAML), and Postman collections (v2.0, v2.1) and
// environments.
//
//   const result = await readApiDescription(text)
//   // { kind, format, name, requests, variables, warnings }
//   // requests:  [{ name, folder, request, optional }]
//   // variables: [{ key, value }] for a new environment
//
// `request` has the shape the API Tester saves: { method, url, headers,
// bodyType, body, form, auth }. Anything that differs per server or user (base
// URL, path parameters, tokens) becomes a {{variable}}. Everything happens on
// this device: references to other files or URLs are reported, not fetched.

export class ApiImportError extends Error {
    constructor(message) {
        super(message)
        this.name = 'ApiImportError'
    }
}

export const MAX_REQUESTS = 2000
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
const NO_AUTH = { type: 'none', username: '', password: '', token: '' }

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asArray = (value) => (Array.isArray(value) ? value : [])
const text = (value) => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value))
const oneLine = (value, max = 120) => {
    const line = text(value).replace(/\s+/g, ' ').trim()
    return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
// {{variables}} may only contain letters, digits, "_", "." and "-"
export const variableName = (name) => text(name).trim().replace(/[^\w.-]+/g, '_') || 'value'

// ---------------------------------------------------------- detection ---

/** 'openapi' | 'swagger' | 'postman' | 'postman-env' | null for a parsed document. */
export function apiDescriptionKind(doc) {
    if (!isObject(doc)) return null
    if (/^3\.\d/.test(text(doc.openapi))) return 'openapi'
    if (/^2(\.\d)?$/.test(text(doc.swagger))) return 'swagger'
    const collection = isObject(doc.collection) ? doc.collection : doc
    if (isObject(collection.info) && Array.isArray(collection.item)) return 'postman'
    if (Array.isArray(doc.values) && (typeof doc._postman_variable_scope === 'string' || (typeof doc.name === 'string' && doc.values.length > 0 && doc.values.every(v => isObject(v) && typeof v.key === 'string')))) return 'postman-env'
    return null
}

async function parseDocument(source) {
    const trimmed = source.replace(/^\uFEFF/, '').trim()
    if (!trimmed) throw new ApiImportError('The file is empty.')
    if (/^[[{]/.test(trimmed)) {
        try {
            return JSON.parse(trimmed)
        } catch (error) {
            throw new ApiImportError(`This isn’t valid JSON: ${error.message}`)
        }
    }
    const { load } = await import('js-yaml')
    try {
        return load(trimmed)
    } catch (error) {
        throw new ApiImportError(`This isn’t valid YAML: ${error.reason || error.message}${error.mark ? ` (line ${error.mark.line + 1})` : ''}`)
    }
}

export async function readApiDescription(source, options = {}) {
    const doc = await parseDocument(source)
    const kind = apiDescriptionKind(doc)
    if (kind === 'openapi' || kind === 'swagger') return convertOpenApi(doc, options)
    if (kind === 'postman') return convertPostman(isObject(doc.collection) ? doc.collection : doc)
    if (kind === 'postman-env') return convertPostmanEnvironment(doc)
    if (isObject(doc) && Array.isArray(doc.requests) && (doc.order || doc.folders)) {
        throw new ApiImportError('This is a Postman v1 collection. Export it again as “Collection v2.1”.')
    }
    throw new ApiImportError('This isn’t an OpenAPI or Swagger description, or a Postman collection or environment.')
}

// Warnings, each once, with a count when it came up more often
function warningList() {
    const counts = new Map()
    return {
        add: (message) => counts.set(message, (counts.get(message) ?? 0) + 1),
        list: () => [...counts].map(([message, count]) => (count > 1 ? `${message} (${count} times)` : message)),
    }
}

// Keeps names apart within a folder: "List pets", "List pets (2)"
function uniqueNames(requests) {
    const seen = new Map()
    for (const item of requests) {
        const key = `${item.folder}\n${item.name}`
        const count = (seen.get(key) ?? 0) + 1
        seen.set(key, count)
        if (count > 1) item.name = `${item.name} (${count})`
    }
    return requests
}

// ------------------------------------------------------ sample values ---

const STRING_FORMATS = {
    date: '2025-01-31', 'date-time': '2025-01-31T12:00:00Z', time: '12:00:00Z', duration: 'PT1H', email: 'user@example.com', 'idn-email': 'user@example.com',
    uuid: '00000000-0000-4000-8000-000000000000', uri: 'https://example.com', url: 'https://example.com', 'uri-reference': '/path', hostname: 'example.com',
    ipv4: '192.0.2.1', ipv6: '2001:db8::1', byte: 'c3RyaW5n', password: 'password',
}
const MAX_SAMPLE_NODES = 3000
const MAX_SAMPLE_DEPTH = 10

/**
 * An example value for a schema: the example, default or first enum value it
 * gives, else a placeholder of the right type. Read-only properties are left
 * out, since this is for requests. `resolve` follows $ref.
 */
function sampleValue(schema, resolve) {
    let nodes = 0
    const visit = (input, depth, refs) => {
        nodes++
        if (nodes > MAX_SAMPLE_NODES || depth > MAX_SAMPLE_DEPTH || !isObject(input)) return undefined
        if (typeof input.$ref === 'string') {
            if (refs.includes(input.$ref)) return undefined // a type that contains itself
            refs = [...refs, input.$ref]
        }
        const node = resolve(input)
        if (!isObject(node)) return undefined
        if (node.example !== undefined) return node.example
        if (Array.isArray(node.examples) && node.examples.length) return node.examples[0]
        if (node.default !== undefined) return node.default
        if (node.const !== undefined) return node.const
        if (Array.isArray(node.enum) && node.enum.length) return node.enum.find(v => v !== null) ?? null

        const type = Array.isArray(node.type) ? node.type.find(t => t !== 'null') : node.type
        const parts = asArray(node.allOf).map(part => visit(part, depth + 1, refs)).filter(isObject)
        const choices = [node.oneOf, node.anyOf].find(list => Array.isArray(list) && list.length)
        if (choices) {
            const choice = choices.map(option => resolve(option)).findIndex(option => isObject(option) && option.type !== 'null')
            const value = visit(choices[Math.max(0, choice)], depth + 1, refs)
            if (!isObject(value)) {
                if (value !== undefined && !node.properties && !parts.length) return value
            } else parts.push(value)
        }
        if (type === 'object' || isObject(node.properties) || parts.length) {
            const out = Object.assign({}, ...parts)
            for (const [key, property] of Object.entries(isObject(node.properties) ? node.properties : {})) {
                if (key === '__proto__' || resolve(property)?.readOnly === true) continue
                const value = visit(property, depth + 1, refs)
                if (value !== undefined) out[key] = value
            }
            return out
        }
        if (type === 'array' || node.items) {
            const item = visit(node.items, depth + 1, refs)
            return item === undefined ? [] : [item]
        }
        if (type === 'integer' || type === 'number') {
            if (typeof node.minimum === 'number') return node.minimum
            return typeof node.maximum === 'number' && node.maximum < 1 ? node.maximum : 1
        }
        if (type === 'boolean') return true
        if (type === 'null') return null
        if (type === 'string' || type === undefined) return STRING_FORMATS[node.format] ?? 'string'
        return undefined
    }
    return visit(schema, 0, [])
}

// --------------------------------------------------- OpenAPI, Swagger ---

// Percent-encodes a query part but leaves {{variables}} readable
const encodeQuery = (value) => text(value).split(/(\{\{[\w.-]+\}\})/).map((part, i) => (i % 2 ? part : encodeURIComponent(part))).join('')

// name=value pairs of a query parameter, by its `style` and `explode`
function queryPairs(param, value) {
    const { name } = param
    if (Array.isArray(value)) {
        const exploded = param.explode ?? (param.collectionFormat ? param.collectionFormat === 'multi' : (param.style ?? 'form') === 'form' && param.type === undefined)
        if (exploded) return value.map(v => [name, v])
        const separator = { spaceDelimited: ' ', pipeDelimited: '|', ssv: ' ', pipes: '|', tsv: '\t' }[param.style ?? param.collectionFormat] ?? ','
        return [[name, value.map(text).join(separator)]]
    }
    if (isObject(value)) {
        if (param.style === 'deepObject') return Object.entries(value).map(([key, v]) => [`${name}[${key}]`, v])
        if (param.explode === false) return [[name, Object.entries(value).flat().map(text).join(',')]]
        return Object.entries(value)
    }
    return [[name, value]]
}

const isJsonType = (type) => /^application\/(?:[\w.+-]+\+)?json\b/i.test(type)
const pickType = (types) => types.find(t => /^application\/json\b/i.test(t)) ?? types.find(isJsonType)
    ?? types.find(t => /x-www-form-urlencoded/i.test(t)) ?? types.find(t => /^multipart\//i.test(t))
    ?? types.find(t => /\bxml\b/i.test(t)) ?? types.find(t => /^text\//i.test(t)) ?? types[0]

function serverUrl(doc, warnings) {
    if (doc.swagger !== undefined) {
        const base = text(doc.basePath).replace(/\/+$/, '')
        const schemes = asArray(doc.schemes)
        const scheme = schemes.includes('https') || !schemes.length ? 'https' : schemes[0]
        if (doc.host) return `${scheme}://${doc.host}${base}`
        warnings.add('The file doesn’t name a server. Set “baseUrl” in the environment to its address.')
        return base
    }
    const servers = asArray(doc.servers).filter(isObject)
    const server = servers[0]
    if (servers.length > 1) warnings.add(`The file lists ${servers.length} servers; “baseUrl” is set to the first one.`)
    const url = text(server?.url).replace(/\{([^{}]+)\}/g, (whole, name) => text(server.variables?.[name]?.default ?? whole)).replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(url)) warnings.add('The file doesn’t name a server. Set “baseUrl” in the environment to its address.')
    return url
}

export function convertOpenApi(doc, { includeOptional = false } = {}) {
    const swagger = doc.swagger !== undefined
    const warnings = warningList()
    const variables = new Map()
    const setVariable = (name, value) => {
        const key = variableName(name)
        if (!variables.has(key)) variables.set(key, text(value))
        return `{{${key}}}`
    }

    const resolve = (node) => {
        let current = node
        for (let hops = 0; isObject(current) && typeof current.$ref === 'string'; hops++) {
            const ref = current.$ref
            if (hops > 20) return {}
            if (!ref.startsWith('#')) {
                warnings.add('Parts that are in other files or at other addresses aren’t loaded and were left out.')
                return {}
            }
            current = ref.slice(1).split('/').slice(1).reduce((value, part) => {
                let key = part.replace(/~1/g, '/').replace(/~0/g, '~')
                try {
                    key = decodeURIComponent(key)
                } catch {
                    // not percent-encoded
                }
                return isObject(value) || Array.isArray(value) ? value[key] : undefined
            }, doc)
        }
        return current
    }
    const sample = (schema) => sampleValue(schema, resolve)

    const baseUrl = serverUrl(doc, warnings)
    setVariable('baseUrl', baseUrl)

    // The example of a parameter, header or media type, else one from its schema
    const exampleOf = (node) => {
        if (node.example !== undefined) return node.example
        if (isObject(node.examples)) {
            const first = resolve(Object.values(node.examples)[0])
            if (first?.value !== undefined) return first.value
        }
        const media = isObject(node.content) ? Object.values(node.content)[0] : null
        return sample(node.schema ?? media?.schema ?? node)
    }

    const schemes = (swagger ? doc.securityDefinitions : doc.components?.securitySchemes) ?? {}
    // Applies the first way to sign in that this page supports
    const applySecurity = (operation, target) => {
        const options = asArray(operation.security ?? doc.security).filter(isObject)
        if (!options.length || options.some(option => !Object.keys(option).length)) return
        let unsupported = null
        for (const option of options) {
            const steps = []
            for (const key of Object.keys(option)) {
                const scheme = resolve(schemes[key])
                const type = text(scheme?.type).toLowerCase()
                const http = text(scheme?.scheme).toLowerCase()
                if (type === 'basic' || (type === 'http' && http === 'basic')) {
                    steps.push(() => { target.auth = { ...NO_AUTH, type: 'basic', username: setVariable('username', ''), password: setVariable('password', '') } })
                } else if (type === 'http' && http === 'bearer') {
                    steps.push(() => { target.auth = { ...NO_AUTH, type: 'bearer', token: setVariable('bearerToken', '') } })
                } else if (type === 'oauth2' || type === 'openidconnect') {
                    steps.push(() => { target.auth = { ...NO_AUTH, type: 'bearer', token: setVariable('accessToken', '') } })
                } else if (type === 'apikey' && scheme.in === 'header') {
                    steps.push(() => target.headers.push({ key: text(scheme.name), value: setVariable(key, '') }))
                } else if (type === 'apikey' && scheme.in === 'query') {
                    steps.push(() => target.query.push([scheme.name, setVariable(key, '')]))
                } else {
                    unsupported = type === 'apikey' ? 'Browsers don’t let pages set cookies, so cookie sign-in has to be done in the API’s own site.' : `The sign-in method “${oneLine(scheme?.scheme || scheme?.type || key, 40)}” isn’t supported here.`
                    steps.length = 0
                    break
                }
            }
            if (steps.length) {
                steps.forEach(step => step())
                return
            }
        }
        if (unsupported) warnings.add(unsupported)
    }

    const applyBody = (operation, params, target) => {
        let types
        let mediaOf
        if (swagger) {
            const body = params.find(p => p.in === 'body')
            const fields = params.filter(p => p.in === 'formData')
            if (!body && !fields.length) return
            const consumes = asArray(operation.consumes ?? doc.consumes).map(text)
            if (body) types = consumes.length ? consumes : ['application/json']
            else types = [fields.some(f => f.type === 'file') || consumes.some(c => /^multipart\//i.test(c)) ? 'multipart/form-data' : 'application/x-www-form-urlencoded']
            const schema = body ? body.schema : { type: 'object', properties: Object.fromEntries(fields.map(f => [f.name, f.type === 'file' ? { type: 'string', format: 'binary' } : f])) }
            mediaOf = () => ({ schema })
        } else {
            const content = resolve(operation.requestBody)?.content
            if (!isObject(content) || !Object.keys(content).length) return
            types = Object.keys(content)
            mediaOf = (type) => resolve(content[type]) ?? {}
        }
        const type = pickType(types)
        const media = mediaOf(type)
        if (/^multipart\//i.test(type)) {
            target.bodyType = 'multipart'
            const properties = resolve(media.schema)?.properties ?? {}
            const value = exampleOf(media)
            for (const [key, v] of Object.entries(isObject(value) ? value : {})) {
                const property = resolve(properties[key])
                if (property?.format === 'binary' || property?.contentMediaType || property?.type === 'file') warnings.add('File fields can’t be sent from here and were left out.')
                else target.form.push({ key, value: text(v) })
            }
            return
        }
        const value = exampleOf(media)
        if (/x-www-form-urlencoded/i.test(type)) {
            target.bodyType = 'form'
            target.body = Object.entries(isObject(value) ? value : {}).map(([key, v]) => `${encodeQuery(key)}=${encodeQuery(v)}`).join('&')
        } else if (isJsonType(type)) {
            target.bodyType = 'json'
            target.body = value === undefined ? '' : typeof value === 'string' && /^\s*[[{]/.test(value) ? value : JSON.stringify(value, null, 2)
            if (!/^application\/json$/i.test(type)) target.headers.push({ key: 'Content-Type', value: type })
        } else {
            target.bodyType = /\bxml\b/i.test(type) ? 'xml' : 'text'
            // Building XML from a schema needs more than the schema says
            target.body = typeof value === 'string' && value !== 'string' ? value : ''
            if (type !== 'application/xml' && !type.includes('*')) target.headers.push({ key: 'Content-Type', value: type })
            if (!target.body) warnings.add('Requests with an XML, text or binary body without an example have an empty body.')
        }
    }

    const acceptOf = (operation) => {
        if (swagger) return pickType(asArray(operation.produces ?? doc.produces).map(text))
        const responses = isObject(operation.responses) ? operation.responses : {}
        const ok = Object.keys(responses).find(code => /^2/.test(code)) ?? 'default'
        const content = resolve(responses[ok])?.content
        return isObject(content) ? pickType(Object.keys(content)) : undefined
    }

    const requests = []
    let total = 0
    for (const [path, rawItem] of Object.entries(isObject(doc.paths) ? doc.paths : {})) {
        const item = resolve(rawItem)
        if (!isObject(item)) continue
        for (const method of METHODS) {
            const operation = item[method]
            if (!isObject(operation)) continue
            total++
            if (requests.length >= MAX_REQUESTS) continue

            // An operation's parameter replaces the path's one with the same name and place
            const params = new Map()
            for (const raw of [...asArray(item.parameters), ...asArray(operation.parameters)]) {
                const param = resolve(raw)
                if (isObject(param) && param.name !== undefined) params.set(`${param.in} ${param.name}`, param)
            }
            const list = [...params.values()]
            const target = { method: method.toUpperCase(), headers: [], query: [], bodyType: 'none', body: '', form: [], auth: NO_AUTH }
            const optional = []

            const accept = acceptOf(operation)
            if (accept && !accept.includes('*')) target.headers.push({ key: 'Accept', value: accept })
            for (const param of list) {
                if (!['query', 'header', 'cookie'].includes(param.in)) continue
                if (param.in === 'cookie') {
                    warnings.add('Cookie parameters were left out: browsers don’t let pages set them.')
                    continue
                }
                if (param.in === 'header' && /^(accept|content-type|authorization)$/i.test(param.name)) continue
                if (param.required !== true && !includeOptional) {
                    optional.push(text(param.name))
                    continue
                }
                const value = exampleOf(param)
                if (param.in === 'query') target.query.push(...queryPairs(param, value ?? ''))
                else target.headers.push({ key: text(param.name), value: Array.isArray(value) ? value.map(text).join(',') : text(value) })
            }
            const url = path.replace(/\{([^{}]+)\}/g, (_, name) => {
                const param = params.get(`path ${name}`)
                return setVariable(name, param ? exampleOf(param) : '')
            })
            applySecurity(operation, target)
            applyBody(operation, list, target)

            const { query, ...request } = target
            requests.push({
                name: oneLine(operation.summary) || oneLine(operation.operationId) || `${target.method} ${path}`,
                folder: oneLine(asArray(operation.tags)[0], 80),
                optional,
                request: { ...request, url: `{{baseUrl}}${url.startsWith('/') ? '' : '/'}${url}${query.length ? `?${query.map(([key, value]) => `${encodeQuery(key)}=${encodeQuery(value)}`).join('&')}` : ''}` },
            })
        }
    }
    if (!total) throw new ApiImportError('The description has no operations to import.')
    if (total > MAX_REQUESTS) warnings.add(`Only the first ${MAX_REQUESTS.toLocaleString()} of ${total.toLocaleString()} operations are listed.`)

    return {
        kind: 'openapi',
        format: swagger ? 'Swagger 2.0' : `OpenAPI ${text(doc.openapi)}`,
        name: oneLine(doc.info?.title, 80) || 'Imported API',
        requests: uniqueNames(requests),
        variables: [...variables].map(([key, value]) => ({ key, value })),
        hasOptional: requests.some(r => r.optional.length > 0) || includeOptional,
        warnings: warnings.list(),
    }
}

// ------------------------------------------------------------ Postman ---

// {{base url}} → {{base_url}}; {{$guid}} and other dynamic ones stay as they are
const fixVariables = (value) => text(value).replace(/\{\{([^{}]*)\}\}/g, (whole, name) => (name.trim().startsWith('$') ? whole : `{{${variableName(name)}}}`))

const enabled = (list) => asArray(list).filter(entry => isObject(entry) && entry.disabled !== true && entry.enabled !== false)
const pairs = (list) => enabled(list).filter(entry => text(entry.key) !== '').map(entry => ({ key: fixVariables(entry.key), value: fixVariables(entry.value) }))

function postmanVariables(list) {
    return enabled(list).filter(v => text(v.key ?? v.id) !== '').map(v => ({ key: variableName(v.key ?? v.id), value: fixVariables(v.value) }))
}

function postmanUrl(url) {
    if (typeof url === 'string') return fixVariables(url)
    if (!isObject(url)) return ''
    let raw = text(url.raw)
    if (!raw) {
        const host = Array.isArray(url.host) ? url.host.join('.') : text(url.host)
        const path = Array.isArray(url.path) ? url.path.map(p => (isObject(p) ? text(p.value) : text(p))).join('/') : text(url.path).replace(/^\//, '')
        const query = enabled(url.query).map(q => (q.value === null || q.value === undefined ? text(q.key) : `${text(q.key)}=${text(q.value)}`)).join('&')
        raw = `${url.protocol ? `${url.protocol}://` : ''}${host}${url.port ? `:${url.port}` : ''}${path ? `/${path}` : ''}${query ? `?${query}` : ''}`
    }
    const values = new Map(asArray(url.variable).filter(isObject).map(v => [text(v.key ?? v.id), fixVariables(v.value)]))
    // Path variables: /users/:id
    const [, address, rest] = /^([^?#]*)([\s\S]*)$/.exec(fixVariables(raw))
    return address.replace(/\/:([A-Za-z_][\w.-]*)(?=\/|$)/g, (_, name) => {
        const value = values.get(name)
        return `/${value ? encodeQuery(value) : `{{${variableName(name)}}}`}`
    }) + rest
}

// Auth settings: a list of { key, value } in v2.1, an object in v2.0
function postmanAuth(auth, target, warnings) {
    if (!isObject(auth)) return
    const type = text(auth.type)
    const settings = auth[type]
    const get = (key) => fixVariables(Array.isArray(settings) ? settings.find(s => s?.key === key)?.value : settings?.[key])
    if (!type || type === 'noauth') return
    if (type === 'basic') target.auth = { ...NO_AUTH, type: 'basic', username: get('username'), password: get('password') }
    else if (type === 'bearer') target.auth = { ...NO_AUTH, type: 'bearer', token: get('token') }
    else if (type === 'oauth2') target.auth = { ...NO_AUTH, type: 'bearer', token: get('accessToken') || '{{accessToken}}' }
    else if (type === 'apikey') {
        const row = { key: get('key'), value: get('value') }
        if (!row.key) return
        if (get('in') === 'query') target.url += `${target.url.includes('?') ? '&' : '?'}${encodeQuery(row.key)}=${encodeQuery(row.value)}`
        else target.headers.push(row)
    } else warnings.add(`“${oneLine(type, 40)}” sign-in isn’t supported here, so those requests have no auth.`)
}

function postmanBody(body, target, warnings) {
    if (!isObject(body) || body.disabled === true) return
    if (body.mode === 'raw') {
        const language = text(body.options?.raw?.language)
        target.body = fixVariables(body.raw)
        const hasType = target.headers.some(h => /^content-type$/i.test(h.key))
        if (language === 'json' || language === 'xml') target.bodyType = language
        else if (language && language !== 'text') target.bodyType = 'text'
        else target.bodyType = hasType ? undefined : target.body ? (/^\s*[[{]/.test(target.body) ? 'json' : 'text') : 'none'
    } else if (body.mode === 'urlencoded') {
        target.bodyType = 'form'
        target.body = pairs(body.urlencoded).map(({ key, value }) => `${encodeQuery(key)}=${encodeQuery(value)}`).join('&')
    } else if (body.mode === 'formdata') {
        target.bodyType = 'multipart'
        const fields = enabled(body.formdata)
        if (fields.some(f => f.type === 'file')) warnings.add('File fields can’t be sent from here and were left out.')
        target.form = pairs(fields.filter(f => f.type !== 'file'))
    } else if (body.mode === 'graphql') {
        target.bodyType = 'json'
        let variables = text(body.graphql?.variables).trim()
        try {
            variables = variables ? JSON.parse(variables) : undefined
        } catch {
            warnings.add('GraphQL variables that aren’t valid JSON were left out.')
            variables = undefined
        }
        target.body = fixVariables(JSON.stringify({ query: text(body.graphql?.query), variables }, null, 2))
    } else if (body.mode === 'file') {
        warnings.add('Requests that send a file as their body have an empty body.')
    }
}

export function convertPostman(collection) {
    const warnings = warningList()
    const requests = []
    let total = 0
    let scripts = 0
    const countScripts = (node) => {
        scripts += asArray(node.event).filter(e => e?.disabled !== true && text(asArray(e?.script?.exec).join('') || (typeof e?.script?.exec === 'string' ? e.script.exec : '')).trim()).length
    }

    const walk = (items, folder, auth, depth) => {
        for (const item of asArray(items)) {
            if (!isObject(item)) continue
            countScripts(item)
            const own = isObject(item.auth) ? item.auth : auth
            if (Array.isArray(item.item)) {
                if (depth < 50) walk(item.item, [...folder, oneLine(item.name, 60) || 'Folder'], own, depth + 1)
                continue
            }
            if (item.request === undefined || item.request === null) continue
            total++
            if (requests.length >= MAX_REQUESTS) continue
            const source = isObject(item.request) ? item.request : { url: item.request }
            const target = {
                method: text(source.method).toUpperCase() || 'GET',
                url: postmanUrl(source.url),
                headers: typeof source.header === 'string'
                    ? source.header.split(/\r?\n/).filter(line => line.includes(':')).map(line => ({ key: fixVariables(line.slice(0, line.indexOf(':')).trim()), value: fixVariables(line.slice(line.indexOf(':') + 1).trim()) }))
                    : pairs(source.header),
                bodyType: 'none', body: '', form: [], auth: NO_AUTH,
            }
            postmanAuth(isObject(source.auth) ? source.auth : own, target, warnings)
            postmanBody(source.body, target, warnings)
            requests.push({ name: oneLine(item.name) || `${target.method} ${oneLine(target.url)}`, folder: folder.join(' / '), optional: [], request: target })
        }
    }
    countScripts(collection)
    walk(collection.item, [], isObject(collection.auth) ? collection.auth : null, 0)

    if (!total) throw new ApiImportError('The collection has no requests to import.')
    if (total > MAX_REQUESTS) warnings.add(`Only the first ${MAX_REQUESTS.toLocaleString()} of ${total.toLocaleString()} requests are listed.`)
    if (scripts) warnings.add(`${scripts === 1 ? 'One script was' : `${scripts} scripts were`} left out: scripts and tests aren’t run here.`)
    if (requests.some(r => /\{\{\s*\$/.test(JSON.stringify(r.request)))) warnings.add('Dynamic variables such as {{$guid}} aren’t filled in; replace them before sending.')

    return {
        kind: 'postman',
        format: 'Postman collection',
        name: oneLine(collection.info?.name, 80) || 'Imported collection',
        requests: uniqueNames(requests),
        variables: postmanVariables(collection.variable),
        hasOptional: false,
        warnings: warnings.list(),
    }
}

export function convertPostmanEnvironment(doc) {
    const variables = postmanVariables(doc.values)
    if (!variables.length) throw new ApiImportError('The environment has no variables to import.')
    return { kind: 'postman-env', format: 'Postman environment', name: oneLine(doc.name, 80) || 'Imported environment', requests: [], variables, hasOptional: false, warnings: [] }
}
