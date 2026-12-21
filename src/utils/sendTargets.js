import { detectFormats } from './detect'
import { MAX_TEXT_HANDOFF } from './fileRouting'

// Which tools a result can be sent to, best first ("Send to…" on every tool's
// output). Every tool listed here reads smart input (hooks/useSmartInput.js).

const BY_FORMAT = {
    'api-description': [['/api-tester']],
    har: [['/har']],
    json: [['/formatters', 'json'], ['/json-schema'], ['/type-converter'], ['/converter', 'json']],
    yaml: [['/converter', 'yaml'], ['/formatters', 'yaml']],
    toml: [['/converter', 'toml']],
    xml: [['/formatters', 'xml'], ['/converter', 'xml']],
    csv: [['/csv-json'], ['/sql']],
    sql: [['/formatters', 'sql']],
    html: [['/formatters', 'html'], ['/html-entity']],
    graphql: [['/formatters', 'graphql']],
    markdown: [['/markdown'], ['/formatters', 'markdown']],
    svg: [['/svg']],
    'data-uri': [['/image-base64', 'decode']],
    jwt: [['/jwt']],
    base64: [['/base64', 'decode']],
    hex: [['/hex']],
    url: [['/url'], ['/qrcode'], ['/urlencode']],
    curl: [['/curl'], ['/api-tester']],
    pem: [['/certificate']],
    ssh: [['/ssh-keys']],
    uuid: [['/uuid']],
    ipv4: [['/cidr']],
    ipv6: [['/cidr']],
    timestamp: [['/unix']],
    color: [['/color'], ['/contrast']],
    cron: [['/cron']],
    'user-agent': [['/ua']],
}
const CODE_FORMATS = new Set(['json', 'yaml', 'toml', 'xml', 'sql', 'html', 'graphql', 'svg'])
const MIN_CONFIDENCE = 0.6
const QR_LIMIT = 1000 // characters; longer codes are hard to scan

/**
 * sendTargets(text, { from }) returns { label, targets: [{ tool, mode? }] }:
 * what the text looks like (or null), and up to `limit` tools for it. `from`,
 * the tool it comes from, is left out. No targets when the text is too long to
 * hand over.
 */
export function sendTargets(text, { from = null, limit = 6 } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_HANDOFF) return { label: null, targets: [] }
    const formats = detectFormats(text).filter(f => f.confidence >= MIN_CONFIDENCE)
    const ids = new Set(formats.map(f => f.id))
    const list = []

    for (const format of formats) {
        let routes = BY_FORMAT[format.id] ?? []
        // Lists of records are tables: CSV and SQL come first
        if (format.id === 'json' && /^\s*\[\s*\{/.test(text)) routes = [['/csv-json'], ['/sql'], ...routes]
        list.push(...routes)
    }
    if (formats.some(f => CODE_FORMATS.has(f.id))) list.push(['/snippets'])

    // Useful for any text
    const lines = text.trim().split('\n', 3).length
    list.push(['/inspect'], ['/diff'])
    if (lines > 2 && !ids.size) list.push(['/list'])
    if (text.length <= QR_LIMIT) list.push(['/qrcode'])
    list.push(['/base64', 'encode'], ['/hash'], ['/privacy-scanner'], ['/text-stats'], ['/recipes'])

    const targets = []
    for (const [tool, mode] of list) {
        if (tool === from || targets.some(t => t.tool === tool)) continue
        targets.push(mode ? { tool, mode } : { tool })
        if (targets.length === limit) break
    }
    return { label: formats[0]?.label ?? null, targets }
}
