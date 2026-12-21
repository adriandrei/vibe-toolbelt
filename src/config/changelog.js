// What's new, newest first. The What's new page lists every entry; people who
// used the app before the newest entry also get a short notice on Home.
//
// `date` is the day the change went live (YYYY-MM-DD). Link an item to a tool
// with `tool` (a path from src/config/tools.js); the tool's name is shown in
// front of the text. New tools also get an `added` date in the registry, which
// shows a "New" badge for a few weeks.
export const CHANGELOG = [
    {
        date: '2026-12-22',
        title: 'A screenshot redactor, SQL, SSH keys and a cleaner look',
        items: [
            { tool: '/redact', text: 'Paste a screenshot, cover, pixelate or blur what’s private, and copy it back. Hidden parts are removed from the image, not just covered up.' },
            { tool: '/sql', text: 'Query CSV, JSON and SQLite files with SQL, entirely in your browser.' },
            { tool: '/ssh-keys', text: 'Fingerprints, randomart and certificates for SSH keys, known_hosts and authorized_keys, plus generating and converting keys.' },
            { tool: '/api-tester', text: 'Import a whole API from an OpenAPI, Swagger or Postman file: its requests are saved as a group, and its variables become an environment.' },
            { tool: '/api-tester', text: 'GraphQL queries, mutations and subscriptions with a schema explorer; streamed POST responses (server-sent events and NDJSON, the way LLM APIs send them) with a joined-text view; binary WebSocket messages and custom close codes.' },
            { text: '“Send to…” on every result: open it straight in a tool that fits, such as JSON in the SQL Playground or a link as a QR code.' },
            { text: 'Faster first load: pages no longer download the code editor (about 1 MB compressed) unless they show one, and the installed app now works offline straight after installing.' },
            { tool: '/formatters', text: 'Fast typing in the editor no longer loses characters.' },
            { text: 'A cleaner, more consistent look: clearer fields and buttons, a tidier sidebar, and the tool list first on Home.' },
            { text: '“New” badges on recently added tools, this page, and a prompt when an update is ready instead of a silent swap.' },
        ],
    },
    {
        date: '2026-11-22',
        title: 'Eight new tools, Smart Drop and share links',
        items: [
            { tool: '/recipes', text: 'Chain decode, encode, compress, hash and format steps, then save or share the recipe.' },
            { tool: '/password-generator', text: 'Random passwords, EFF diceware passphrases and PINs.' },
            { tool: '/jwt-builder', text: 'Create and sign JWTs with HMAC, RSA, ECDSA or EdDSA keys.' },
            { tool: '/certificate', text: 'Decode certificates and chains, CSRs and keys.' },
            { tool: '/json-schema', text: 'Validate JSON against any draft of JSON Schema.' },
            { tool: '/har', text: 'Inspect browser network recordings and strip secrets before sharing them.' },
            { tool: '/timezones', text: 'Compare times across zones and plan meetings.' },
            { tool: '/contrast', text: 'Check colour pairs against WCAG AA and AAA.' },
            { tool: '/formatters', text: 'Now also formats HTML, CSS, JavaScript, TypeScript, YAML, GraphQL and Markdown.' },
            { tool: '/api-tester', text: 'WebSocket and server-sent event clients; history leaves out tokens and passwords unless you ask it to keep them.' },
            { text: 'Smart Drop: drop a file anywhere to pick the tool that opens it. The installed app also shows up in “Open with”.' },
            { text: 'Share links in eight tools, backup and restore in Settings, and recently used tools on Home and in search.' },
        ],
    },
]

export const LATEST_CHANGE = CHANGELOG[0].date
