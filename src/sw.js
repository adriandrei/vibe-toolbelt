// Service worker built by vite-plugin-pwa (strategies: 'injectManifest').
// Behaves like the plugin's generated worker with registerType: 'prompt', plus
// the runtime caches and share target below. A new version waits until the
// page asks for it (the "Reload" button of src/components/UpdatePrompt.jsx)
// or every tab of the app has closed.
import { clientsClaim } from 'workbox-core'
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst, StaleWhileRevalidate } from 'workbox-strategies'
import { ExpirationPlugin } from 'workbox-expiration'
import { CacheableResponsePlugin } from 'workbox-cacheable-response'

self.addEventListener('message', (event) => {
    if (event.data?.type === 'SKIP_WAITING') self.skipWaiting()
})
clientsClaim()

precacheAndRoute(self.__WB_MANIFEST)
cleanupOutdatedCaches()

// Client-side routes (e.g. /jwt) fall back to the cached app shell when offline.
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), { denylist: [/^\/ffmpeg\//] }))

// The ffmpeg core (~32 MB) is too big to precache. Pages request it as
// /ffmpeg/ffmpeg-core.*?v=<version>, so the first use stores that version here and
// Video Studio works offline afterwards. Old versions age out.
registerRoute(
    ({ url }) => url.origin === self.location.origin && url.pathname.startsWith('/ffmpeg/'),
    new CacheFirst({
        cacheName: 'ffmpeg-core',
        plugins: [
            new ExpirationPlugin({ maxEntries: 4 }),
            new CacheableResponsePlugin({ statuses: [0, 200] }),
        ],
    })
)

// Web Share Target (manifest share_target): when files or text are shared to
// the installed app, the share sheet POSTs them here. They're kept in a cache
// for the page, which opens with ?share-target=1 and offers the matching tools
// (src/components/SmartDrop.jsx reads and then deletes the cache).
const SHARE_CACHE = 'share-target'
registerRoute(
    ({ url }) => url.origin === self.location.origin && url.pathname === '/share-target',
    async ({ request }) => {
        try {
            const form = await request.formData()
            await caches.delete(SHARE_CACHE)
            const cache = await caches.open(SHARE_CACHE)
            const files = form.getAll('files').filter(value => typeof value !== 'string')
            const manifest = { files: [] }
            for (const key of ['title', 'text', 'url']) {
                const value = form.get(key)
                manifest[key] = typeof value === 'string' ? value : ''
            }
            await Promise.all(files.map((file, index) => {
                const key = `/share-target/file-${index}`
                manifest.files.push({ key, name: file.name, type: file.type })
                return cache.put(key, new Response(file, { headers: { 'content-type': file.type || 'application/octet-stream' } }))
            }))
            await cache.put('/share-target/manifest.json', new Response(JSON.stringify(manifest), { headers: { 'content-type': 'application/json' } }))
        } catch {
            // Open the app anyway; there's just nothing to pick up
        }
        return Response.redirect('/?share-target=1', 303)
    },
    'POST'
)

// Large tool-specific chunks left out of the precache (Faker, Monaco, the HEIC
// decoder, PDF libraries, zxcvbn, the LLM worker) are kept here once a tool has
// loaded them, along with the fonts.
// WebAssembly that tools fetch on demand (the SQL Playground's SQLite, ~690 KB)
// isn't precached; it's kept here once loaded. Its name carries a content
// hash, so a cached copy never goes stale.
registerRoute(
    ({ url }) => url.origin === self.location.origin && url.pathname.startsWith('/assets/') && url.pathname.endsWith('.wasm'),
    new CacheFirst({
        cacheName: 'wasm-assets',
        plugins: [
            new ExpirationPlugin({ maxEntries: 10 }),
            new CacheableResponsePlugin({ statuses: [200] }),
        ],
    })
)

registerRoute(
    ({ request, url }) => url.origin === self.location.origin &&
        ['script', 'worker', 'style', 'font'].includes(request.destination),
    new StaleWhileRevalidate({
        cacheName: 'app-assets',
        plugins: [new ExpirationPlugin({ maxEntries: 200 })],
    })
)
