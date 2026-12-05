import StatusBanner from '../ui/StatusBanner'

/**
 * Why a fetch() got no response at all. Browsers don't tell pages, so this
 * lists the likely causes for this request: failure = { origin, offline,
 * mixed, credentials, preflight (the headers that need a CORS preflight) }.
 */
export default function NetworkFailure({ failure }) {
    const { preflight = [] } = failure
    return (
        <StatusBanner tone="danger" title="No response: the request was blocked or the server couldn’t be reached">
            <p>The browser doesn’t tell pages why a request failed. Likely causes:</p>
            <ul className="api-rt-causes">
                {failure.offline && <li><strong>You’re offline.</strong> Check your connection.</li>}
                {failure.mixed && <li><strong>Mixed content:</strong> this page is served over https://, so the browser blocks plain http:// requests. Use https://.</li>}
                <li>
                    <strong>CORS:</strong> the server has to allow requests from {failure.origin} with an Access-Control-Allow-Origin header.
                    {preflight.length > 0 && <> Because of {preflight.join(', ')}, the browser first sends a preflight (OPTIONS) request, and the server must list {preflight.length === 1 ? 'that header' : 'those headers'} in Access-Control-Allow-Headers.</>}
                    {failure.method && failure.method !== 'GET' && failure.method !== 'POST' && <> {failure.method} requests also need the method in Access-Control-Allow-Methods.</>}
                    {failure.credentials && <> With “Send cookies” on, it must also send Access-Control-Allow-Credentials: true and name this origin exactly, not *.</>}
                </li>
                <li><strong>The server can’t be reached:</strong> a wrong host name, a DNS failure, a refused connection or an invalid TLS certificate.</li>
                <li><strong>An extension</strong>, such as an ad or privacy blocker, cancelled it.</li>
            </ul>
            <p>The browser’s developer console shows the exact reason.</p>
        </StatusBanner>
    )
}
