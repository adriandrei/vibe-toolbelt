import { RefreshCw, X } from 'lucide-react'
import { useRegisterSW } from 'virtual:pwa-register/react'

// While the app is open, check for a new version this often.
const UPDATE_CHECK_MS = 60 * 60 * 1000

/**
 * Registers the service worker (src/sw.js) and, when a new version has been
 * downloaded, asks before switching to it: reloading clears what's typed in
 * the tab, so it's the user's call. "Later" keeps the current version until
 * every tab of the app is closed.
 */
export default function UpdatePrompt() {
    const {
        needRefresh: [needRefresh, setNeedRefresh],
        updateServiceWorker,
    } = useRegisterSW({
        onRegisteredSW(_url, registration) {
            if (!registration) return
            setInterval(() => {
                if (navigator.onLine !== false) registration.update().catch(() => {})
            }, UPDATE_CHECK_MS)
        },
    })

    if (!needRefresh) return null

    return (
        <div className="update-toast" role="status" aria-live="polite">
            <RefreshCw size={18} aria-hidden="true" className="update-toast-icon" />
            <div className="update-toast-text">
                <strong>A new version is ready</strong>
                <span>Reload to update. Anything you typed in this tab will be cleared.</span>
            </div>
            <div className="update-toast-actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => updateServiceWorker(true)}>Reload</button>
                <button type="button" className="icon-btn icon-btn-sm" onClick={() => setNeedRefresh(false)} aria-label="Update later">
                    <X size={16} aria-hidden="true" />
                </button>
            </div>
        </div>
    )
}
