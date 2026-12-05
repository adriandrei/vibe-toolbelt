import { memo, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
    ArrowRightLeft, BadgeCheck, CircleAlert, Download, Eye, EyeOff, FileBadge, FileKey2, FileText, KeyRound,
    Loader2, LockKeyhole, Minus, Search, Server, Trash2, X,
} from 'lucide-react'
import ToolHeader from '../components/ui/ToolHeader'
import CopyButton from '../components/ui/CopyButton'
import Field from '../components/ui/Field'
import FileDropZone from '../components/ui/FileDropZone'
import SegmentedControl from '../components/ui/SegmentedControl'
import StatusBanner from '../components/ui/StatusBanner'
import EmptyState from '../components/ui/EmptyState'
import { useToast } from '../components/ToastProvider'
import { useSmartInput } from '../hooks/useSmartInput'
import { useIncomingFiles } from '../hooks/useIncomingFiles'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { useRegisterAIContext } from '../hooks/useRegisterAIContext'
import { useNow } from '../utils/clock'
import { downloadText, formatBytes } from '../utils/download'
import { openInTool } from '../utils/smartNav'
import { pemEncode } from '../utils/pem'
import {
    CERT_FOREVER,
    CURVES,
    MAX_INPUT_CHARS,
    certificateStatus,
    conversionProblem,
    findKnownHostMatches,
    formatPublicKeyLine,
    formatRfc4716,
    formatSshTime,
    inspectSsh,
    keyFingerprints,
    keyToJwk,
    keyToPkcs1,
    keyToSpki,
    knownHostsName,
    verifyCertificateSignature,
} from '../utils/ssh'
import { ALGORITHMS, DEFAULT_KDF_ROUNDS, EC_CURVES, RSA_SIZES, convertPrivateKey, generateSshKeyPair, supportsEd25519 } from '../utils/sshPrivate'
import './SshKeys.css'

const TABS = [
    { value: 'inspect', label: 'Inspect', icon: Search },
    { value: 'generate', label: 'Generate', icon: KeyRound },
    { value: 'convert', label: 'Convert', icon: ArrowRightLeft },
]
const TAB_VALUES = new Set(TABS.map(t => t.value))
const PAGE_SIZE = 50
const MAX_FILE_BYTES = MAX_INPUT_CHARS
const TONE_BADGE = { success: 'badge-success', warning: 'badge-warning', danger: 'badge-danger' }
const DEFAULT_GENERATE = { algorithm: 'ed25519', curve: 'P-256', bits: 3072 }
const PLACEHOLDER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI… you@example.com\n\nor an authorized_keys or known_hosts file, a certificate (*-cert.pub), an OpenSSH private key, or a PEM or JWK public key'

const Spinner = (props) => <Loader2 {...props} className="spin" />
const timestamp = () => Date.now() // read in event handlers only
const plural = (n, word, words = `${word}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? word : words}`

// File names in the style ssh-keygen uses
const FILE_BASE = { 'ssh-ed25519': 'id_ed25519', 'sk-ssh-ed25519@openssh.com': 'id_ed25519_sk', 'ssh-rsa': 'id_rsa', 'ssh-dss': 'id_dsa', 'sk-ecdsa-sha2-nistp256@openssh.com': 'id_ecdsa_sk' }
const fileBase = (key) => FILE_BASE[key.info.plain] ?? 'id_ecdsa'
const OCTET = 'application/octet-stream'

// Dropped, picked or handed-over files, read as text (keys and their files are text)
async function readTextFiles(files) {
    const loaded = []
    for (const file of files) {
        if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is larger than ${formatBytes(MAX_FILE_BYTES)}.`)
        const text = await file.text()
        if (text.includes('\u0000')) throw new Error(`${file.name} isn’t a text file. SSH keys, authorized_keys and known_hosts files are text.`)
        loaded.push({ name: file.name, size: file.size, text })
    }
    return loaded
}

function formatLocal(ms) {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
}

function formatUtc(seconds) {
    const text = formatSshTime(seconds, { utc: true })
    return text ? `${text.replace('T', ' ')} UTC` : null
}

// What ssh-keygen -l prints as the comment for each kind of input
function keygenComment(item) {
    switch (item.kind) {
        case 'privateKey':
            return item.privateKey.encrypted ? null : item.privateKey.comment
        case 'rfc4716':
            return item.comment || null
        case 'pem':
        case 'jwk':
            return null
        default:
            return item.keygenComment
    }
}

const itemKey = (item) => item.key ?? item.privateKey?.publicKey ?? null

function kicker(item, { showLine, file }) {
    const cert = item.key?.certificate
    const parts = [{
        key: item.bare ? 'Public key data' : cert ? `${cert.type === 'user' ? 'User' : 'Host'} certificate` : 'Public key',
        authorized: 'authorized_keys entry',
        known: 'known_hosts entry',
        pem: item.format,
        rfc4716: 'RFC 4716 public key',
        jwk: item.private ? 'JWK with a private key' : 'JWK',
        privateKey: 'OpenSSH private key',
        pemPrivate: 'PEM private key',
        x509: 'X.509',
    }[item.kind] ?? 'Not an SSH key']
    if (cert && (item.kind === 'authorized' || item.kind === 'known')) parts.push('certificate')
    if (file) parts.push(file)
    if (showLine && item.line) parts.push(`line ${item.line}`)
    if (item.part) parts.push(`key ${item.part}`)
    return parts.join(' · ')
}

function title(item) {
    const key = itemKey(item)
    if (item.kind === 'known') return item.hosts.hashed ? 'Hashed host name' : item.hosts.text
    if (key?.certificate) return key.certificate.keyId || 'Certificate without a key ID'
    if (item.kind === 'privateKey') return item.privateKey?.comment || `${key ? key.kind : 'Unreadable'} private key`
    return item.comment || `${key.kind} key`
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

function FingerprintRow({ label, value, copyLabel }) {
    return (
        <div className="ssh-fp-row">
            <span className="ssh-fp-label">{label}</span>
            <span className="ssh-code">{value}</span>
            <CopyButton text={value} iconOnly label={copyLabel} />
        </div>
    )
}

function Fingerprints({ fp }) {
    return (
        <div className="ssh-section">
            <h3 className="ssh-section-title">Fingerprints</h3>
            <div className="ssh-fp-grid">
                <div className="ssh-fps">
                    <FingerprintRow label="ssh-keygen -l" value={fp.line} copyLabel="Copy the ssh-keygen -l line" />
                    <FingerprintRow label="SHA256" value={fp.sha256} copyLabel="Copy the SHA256 fingerprint" />
                    <FingerprintRow label="MD5" value={fp.md5} copyLabel="Copy the MD5 fingerprint" />
                </div>
                <div className="ssh-art-box">
                    <pre className="ssh-art" role="img" aria-label={`Randomart of ${fp.sha256}`}>{fp.randomart}</pre>
                    <CopyButton text={fp.randomart} label="Copy randomart" />
                </div>
            </div>
        </div>
    )
}

function OutputBlock({ label, text, fileName, mime = OCTET, secret = false, hint, children }) {
    const headingId = useId()
    const [shown, setShown] = useState(!secret)
    const lines = text.trimEnd().split('\n').length
    return (
        <div className={`ssh-output${secret ? ' is-secret' : ''}`} role="group" aria-labelledby={headingId}>
            <div className="ssh-output-head">
                <div className="ssh-output-name">
                    <h3 id={headingId} className="ssh-output-title">
                        {secret && <LockKeyhole size={14} aria-hidden="true" />}
                        {label}
                    </h3>
                    {fileName && <span className="ssh-file-name">{fileName}</span>}
                </div>
                <div className="ssh-actions">
                    {secret && (
                        <button type="button" className="btn btn-ghost btn-sm" aria-pressed={shown} onClick={() => setShown(s => !s)}>
                            {shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                            {shown ? 'Hide' : 'Show'}
                        </button>
                    )}
                    <CopyButton text={text} label="Copy" />
                    {fileName && (
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => downloadText(text, fileName, mime)} aria-label={`Download ${fileName}`}>
                            <Download size={14} aria-hidden="true" /> Download
                        </button>
                    )}
                </div>
            </div>
            {shown
                ? <pre className="code-well ssh-pre" tabIndex={0}>{text}</pre>
                : <div className="ssh-hidden">Hidden ({plural(lines, 'line')}). Show it, or copy or download it without looking.</div>}
            {hint && <div className="field-hint">{hint}</div>}
            {children}
        </div>
    )
}

function Warnings({ warnings }) {
    if (!warnings?.length) return null
    return warnings.map(w => (
        <StatusBanner key={w.text} tone={w.tone}>{w.text}</StatusBanner>
    ))
}

function SecretBanner({ onClear, children }) {
    return (
        <StatusBanner
            tone="warning"
            icon={LockKeyhole}
            title="This is a secret key"
            action={onClear && <button type="button" className="btn btn-sm btn-secondary" onClick={onClear}>Clear input</button>}
        >
            {children ?? 'Anyone who has it can log in as its owner. It was read in this tab only: nothing is uploaded or stored, and only its public half is shown here.'}
        </StatusBanner>
    )
}

function CertStatusBadge({ cert }) {
    const now = useNow()
    const status = certificateStatus(cert, now)
    return <span className={`badge ${TONE_BADGE[status.tone]}`}>{status.text}</span>
}

function ExpiryBadge({ expiry }) {
    const now = useNow()
    const days = Math.round((expiry.ms - now) / 86_400_000)
    if (expiry.ms < now) return <span className="badge badge-danger">Expired</span>
    return <span className={`badge ${days <= 30 ? 'badge-warning' : 'badge-success'}`}>{days < 1 ? 'Expires today' : `Expires in ${plural(days, 'day')}`}</span>
}

function CertSignature({ cert }) {
    const [state, setState] = useState({ cert: null, result: null })
    useEffect(() => {
        let cancelled = false
        verifyCertificateSignature(cert).then((result) => {
            if (!cancelled) setState({ cert, result })
        })
        return () => {
            cancelled = true
        }
    }, [cert])
    const result = state.cert === cert ? state.result : null
    if (!result) return <span className="ssh-check ssh-muted"><Spinner size={14} aria-hidden="true" /> Checking…</span>
    if (result.status === 'valid') return <span className="ssh-check tone-success"><BadgeCheck size={16} aria-hidden="true" /> Valid: signed by this CA</span>
    if (result.status === 'invalid') return <span className="ssh-check tone-danger"><CircleAlert size={16} aria-hidden="true" /> Invalid. {result.reason}</span>
    return <span className="ssh-check ssh-muted"><Minus size={16} aria-hidden="true" /> Not checked: {result.reason}</span>
}

function TimeValue({ seconds, empty }) {
    if (seconds === null) return <span>{empty}</span>
    const utc = formatUtc(seconds)
    if (!utc) return <span className="mono">{String(seconds)} (beyond the year 9999)</span>
    return (
        <>
            <div>{formatLocal(Number(seconds) * 1000)}</div>
            <div className="ssh-meta mono">{utc}</div>
        </>
    )
}

function OptionList({ options, empty }) {
    if (!options.length) return <span className="ssh-muted">{empty}</span>
    return (
        <ul className="ssh-options">
            {options.map((o, i) => (
                <li key={`${o.name}-${i}`}>
                    <code className="ssh-code">{o.name}{o.value !== null && o.value !== undefined ? ` ${o.value}` : ''}</code>
                    <span className="ssh-option-text">{o.description ?? (o.known ? '' : 'Unknown to OpenSSH')}</span>
                </li>
            ))}
        </ul>
    )
}

function CertificateDetails({ cert }) {
    const ca = cert.caKey
    const caFingerprint = useMemo(() => keyFingerprints(ca).sha256, [ca])
    const noPrincipals = cert.type === 'host'
        ? 'None: valid for any host name'
        : 'None: sshd accepts it only through an authorized_keys cert-authority line without a principals option'
    return (
        <div className="ssh-section">
            <h3 className="ssh-section-title">Certificate</h3>
            <dl className="ssh-fields">
                <dt>Type</dt>
                <dd>{cert.type === 'user' ? 'User certificate: logs a user in' : 'Host certificate: proves a server’s identity'}</dd>
                <dt>Key ID</dt>
                <dd className="ssh-code">“{cert.keyId}”</dd>
                <dt>Serial</dt>
                <dd className="ssh-code">{String(cert.serial)}</dd>
                <dt>Valid from</dt>
                <dd><TimeValue seconds={cert.validAfter === 0n ? null : cert.validAfter} empty="Always (no start)" /></dd>
                <dt>Valid until</dt>
                <dd><TimeValue seconds={cert.validBefore === CERT_FOREVER ? null : cert.validBefore} empty="Forever (no end)" /></dd>
                <dt>Principals</dt>
                <dd>
                    {cert.principals.length
                        ? <ul className="ssh-chips">{cert.principals.map((p, i) => <li key={`${p}-${i}`} className="ssh-chip">{p}</li>)}</ul>
                        : <span className="ssh-muted">{noPrincipals}</span>}
                </dd>
                <dt>Critical options</dt>
                <dd><OptionList options={cert.critical} empty="None" /></dd>
                <dt>Extensions</dt>
                <dd><OptionList options={cert.extensions} empty={cert.type === 'user' ? 'None: no terminal, forwarding or ~/.ssh/rc' : 'None'} /></dd>
                <dt>Signing CA</dt>
                <dd>
                    <div className="ssh-inline">
                        <span>{ca.kind} · {ca.bits}-bit</span>
                        <span className="ssh-code">{caFingerprint}</span>
                        <CopyButton text={caFingerprint} iconOnly label="Copy the CA fingerprint" />
                        <CopyButton text={formatPublicKeyLine(ca)} iconOnly label="Copy the CA public key" />
                    </div>
                    <div className="ssh-meta">Signed with {cert.signatureType}</div>
                </dd>
                <dt>Signature</dt>
                <dd><CertSignature cert={cert} /></dd>
            </dl>
        </div>
    )
}

function HostList({ item }) {
    const { hosts } = item
    if (hosts.hashed) {
        return (
            <>
                <div className="ssh-code">{hosts.text}</div>
                <div className="ssh-meta">Hashed with ssh-keygen -H, so the name can’t be read back. Use “Check a host name” above.</div>
            </>
        )
    }
    return (
        <ul className="ssh-chips">
            {hosts.patterns.map((p, i) => <li key={`${p.pattern}-${i}`} className={`ssh-chip${p.negated ? ' is-negated' : ''}`}>{p.negated ? `not ${p.pattern}` : p.pattern}</li>)}
        </ul>
    )
}

const MARKERS = {
    'cert-authority': ['@cert-authority', 'A certificate authority: ssh trusts host certificates it signed for these hosts.'],
    revoked: ['@revoked', 'Revoked: ssh refuses this key for these hosts, even when it’s listed elsewhere.'],
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function CardHead({ kickerText, titleText, headingId, badges, actions }) {
    return (
        <div className="ssh-head">
            <div className="ssh-head-main">
                <div className="ssh-kicker">{kickerText}</div>
                <h2 id={headingId} className="ssh-title">{titleText}</h2>
                {badges && <div className="ssh-badges">{badges}</div>}
            </div>
            {actions && <div className="ssh-actions">{actions}</div>}
        </div>
    )
}

function KeyCard({ item, showLine, match, matchName, onConvert, onClear }) {
    const headingId = useId()
    const key = itemKey(item)
    const fp = useMemo(() => keyFingerprints(key, keygenComment(item)), [key, item])
    const publicLine = useMemo(() => formatPublicKeyLine(key, item.kind === 'privateKey' ? item.privateKey.comment : item.comment), [key, item])
    const cert = key.certificate
    const curve = key.info.curve ? CURVES[key.info.curve] : null
    const priv = item.kind === 'privateKey' ? item.privateKey : null
    const marker = item.marker ? MARKERS[item.marker] : null
    const expiry = item.kind === 'authorized' && !item.optionsError ? item.options.find(o => o.expiry)?.expiry : null
    const showPublic = ['pem', 'jwk', 'rfc4716', 'privateKey', 'key'].includes(item.kind) && (item.kind !== 'key' || item.bare)

    return (
        <section className="card ssh-card" aria-labelledby={headingId}>
            <CardHead
                kickerText={kicker(item, { showLine, file: item.file })}
                titleText={title(item)}
                headingId={headingId}
                badges={(
                    <>
                        <span className="badge badge-primary">{key.label}</span>
                        <span className="badge">{key.bits}-bit</span>
                        {marker && <span className={`badge ${item.marker === 'revoked' ? 'badge-danger' : 'badge-info'}`}>{marker[0]}</span>}
                        {cert && <CertStatusBadge cert={cert} />}
                        {expiry && <ExpiryBadge expiry={expiry} />}
                        {item.optionsError && <span className="badge badge-danger">Ignored by sshd</span>}
                        {priv && <span className={`badge ${priv.encrypted ? 'badge-success' : 'badge-warning'}`}>{priv.encrypted ? 'Passphrase protected' : 'No passphrase'}</span>}
                        {item.private && <span className="badge badge-warning">Private key</span>}
                        {match === 'match' && <span className="badge badge-success">Matches {matchName}</span>}
                        {match === 'negated' && <span className="badge badge-warning">Excludes {matchName}</span>}
                    </>
                )}
                actions={(
                    <>
                        <CopyButton text={publicLine} label="Copy public key" />
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onConvert(publicLine)} title="Open the public key in Convert (PEM, JWK, RFC 4716)">
                            <ArrowRightLeft size={14} aria-hidden="true" /> Convert
                        </button>
                    </>
                )}
            />

            {priv && <SecretBanner onClear={onClear} />}
            {item.private && <SecretBanner onClear={onClear}>This JWK holds a private key. It was read in this tab only: nothing is uploaded or stored, and only its public part is shown here.</SecretBanner>}
            {priv?.damage && <StatusBanner tone="danger" title="The file is damaged">{priv.damage} ssh-keygen and ssh won’t load it.</StatusBanner>}
            {item.optionsError && <StatusBanner tone="danger" title="sshd ignores this line">{item.optionsError}</StatusBanner>}
            <Warnings warnings={key.warnings} />

            <dl className="ssh-fields">
                <dt>Key type</dt>
                <dd><span className="ssh-code">{key.type}</span> <span className="ssh-meta">{key.kind}</span></dd>
                <dt>Size</dt>
                <dd>{key.bits} bits{curve ? ` · curve ${curve.name} (${curve.aliases})` : ''}</dd>
                {key.fields.application !== undefined && (
                    <>
                        <dt>Application</dt>
                        <dd className="ssh-code">{key.fields.application}</dd>
                    </>
                )}
                {item.kind === 'known' && (
                    <>
                        <dt>Hosts</dt>
                        <dd><HostList item={item} /></dd>
                        {marker && (
                            <>
                                <dt>Marker</dt>
                                <dd>{marker[1]}</dd>
                            </>
                        )}
                    </>
                )}
                {item.kind === 'authorized' && (
                    <>
                        <dt>Options</dt>
                        <dd>
                            {item.optionsError ? (
                                <>
                                    <code className="ssh-code">{item.optionsText}</code>
                                    <div className="ssh-meta">None of them apply: sshd ignores the line.</div>
                                </>
                            ) : item.options.length ? (
                                <ul className="ssh-options">
                                    {item.options.map((o, i) => (
                                        <li key={`${o.raw}-${i}`}>
                                            <code className="ssh-code">{o.raw}</code>
                                            <span className="ssh-option-text">
                                                {o.description}
                                                {o.expiry && (o.expiry.utc
                                                    ? <> {o.expiry.display} ({formatLocal(o.expiry.ms)} here)</>
                                                    : <> {o.expiry.display}, in the server’s time zone</>)}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            ) : <span className="ssh-muted">None: the key can do whatever sshd allows</span>}
                        </dd>
                    </>
                )}
                {priv && (
                    <>
                        <dt>Protection</dt>
                        <dd>
                            {priv.encrypted
                                ? `Passphrase: ${priv.cipherLabel}, key from bcrypt with ${plural(priv.rounds ?? 0, 'round')}`
                                : 'None: anyone with the file can use it'}
                            {!priv.encrypted && <div className="ssh-meta">Add one with <code className="ssh-code">ssh-keygen -p -f {fileBase(key)}</code></div>}
                        </dd>
                    </>
                )}
                {item.kind !== 'known' && (
                    <>
                        <dt>Comment</dt>
                        <dd>
                            {priv?.encrypted
                                ? <span className="ssh-muted">Encrypted along with the key</span>
                                : (priv ? priv.comment : item.comment) || <span className="ssh-muted">None</span>}
                        </dd>
                    </>
                )}
                {item.kind === 'known' && item.comment && (
                    <>
                        <dt>Comment</dt>
                        <dd>{item.comment}</dd>
                    </>
                )}
            </dl>

            {cert && <CertificateDetails cert={cert} />}
            <Fingerprints fp={fp} />
            {showPublic && <OutputBlock label="OpenSSH public key" text={`${publicLine}\n`} fileName={`${fileBase(key)}.pub`} />}
        </section>
    )
}

function PemPrivateCard({ item, showLine, onConvert, onClear }) {
    const headingId = useId()
    return (
        <section className="card ssh-card" aria-labelledby={headingId}>
            <CardHead kickerText={kicker(item, { showLine, file: item.file })} titleText={item.label} headingId={headingId} />
            <SecretBanner onClear={onClear}>Anyone who has it can sign or log in as its owner. It was read in this tab only: nothing is uploaded or stored.</SecretBanner>
            <StatusBanner
                tone="info"
                title="A PEM private key, not an OpenSSH one"
                action={!item.encrypted && (
                    <button type="button" className="btn btn-sm btn-secondary" onClick={() => onConvert(item.raw)}>
                        <ArrowRightLeft size={14} aria-hidden="true" /> Convert to OpenSSH
                    </button>
                )}
            >
                {item.encrypted
                    ? <>It’s encrypted. Decrypt it with <code className="ssh-code">openssl pkey -in key.pem -out plain.pem</code>, or let ssh-keygen convert it: <code className="ssh-code">ssh-keygen -p -f key.pem</code>.</>
                    : 'Convert it to an OpenSSH key here.'}{' '}
                The <Link to="/certificate">Certificate & Key Inspector</Link> shows its type and size.
            </StatusBanner>
        </section>
    )
}

function OtherCard({ item, showLine }) {
    const navigate = useNavigate()
    if (item.kind === 'x509') {
        return (
            <StatusBanner
                tone="info"
                title={`${item.label} · line ${item.line}`}
                action={(
                    <button type="button" className="btn btn-sm btn-secondary" onClick={() => openInTool(navigate, '/certificate', { input: item.raw })}>
                        <FileBadge size={14} aria-hidden="true" /> Open in Certificate & Key Inspector
                    </button>
                )}
            >
                X.509 certificates aren’t SSH keys or certificates.
            </StatusBanner>
        )
    }
    return <StatusBanner tone="info" title={`Not supported: ${item.label}${showLine && item.line ? ` · line ${item.line}` : ''}`}>{item.message}</StatusBanner>
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

function summarize(items) {
    const counts = new Map()
    const names = {
        key: ['public key', 'public keys'],
        certificate: ['certificate', 'certificates'],
        authorized: ['authorized_keys entry', 'authorized_keys entries'],
        known: ['known_hosts entry', 'known_hosts entries'],
        privateKey: ['private key', 'private keys'],
        pemPrivate: ['PEM private key', 'PEM private keys'],
        pem: ['PEM public key', 'PEM public keys'],
        rfc4716: ['RFC 4716 key', 'RFC 4716 keys'],
        jwk: ['JWK', 'JWKs'],
        x509: ['X.509 block', 'X.509 blocks'],
    }
    for (const item of items) {
        const kind = item.kind === 'key' && item.key.certificate ? 'certificate' : item.kind
        if (names[kind]) counts.set(kind, (counts.get(kind) ?? 0) + 1)
    }
    return [...counts].map(([kind, n]) => plural(n, ...names[kind])).join(' · ')
}

// Which known_hosts entries match the host typed in the check field (HMAC-SHA1 is async)
function useHostCheck(knownItems) {
    const [query, setQuery] = useState({ host: '', port: '22' })
    const debounced = useDebouncedValue(query, 200)
    const [state, setState] = useState({ query: null, items: null, result: null })
    useEffect(() => {
        if (!knownItems.length || !debounced.host.trim()) return undefined
        let cancelled = false
        findKnownHostMatches(knownItems, debounced.host, Number(debounced.port) || 22).then((result) => {
            if (!cancelled) setState({ query: debounced, items: knownItems, result })
        })
        return () => {
            cancelled = true
        }
    }, [debounced, knownItems])
    const result = query.host.trim() && state.query === debounced && state.items === knownItems ? state.result : null
    return { query, setQuery, result }
}

function HostCheck({ items, query, setQuery, result }) {
    const { host, port } = query
    const matched = result ? items.filter(i => result.matches.get(i.index) === 'match') : []
    const negated = result ? items.filter(i => result.matches.get(i.index) === 'negated') : []
    const describe = (i) => `line ${i.line}${i.marker ? ` (@${i.marker})` : ''}`
    const portValue = Number(port)
    const portError = port.trim() && (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) ? 'A port is 1 to 65535.' : null
    const current = result

    return (
        <section className="card ssh-hostcheck">
            <div className="ssh-hostcheck-fields">
                <Field label="Check a host name" hint="Hashed and plain entries are both checked. Names are compared in lower case, as ssh does." className="ssh-host-field">
                    <input type="text" value={host} onChange={(e) => setQuery({ host: e.target.value, port })} placeholder="github.com" spellCheck={false} autoComplete="off" autoCapitalize="off" />
                </Field>
                <Field label="Port" error={portError} className="ssh-port-field">
                    <input type="number" min="1" max="65535" value={port} onChange={(e) => setQuery({ host, port: e.target.value })} />
                </Field>
            </div>
            <div aria-live="polite" className="ssh-hostcheck-result">
                {current && (
                    matched.length
                        ? <span className="ssh-check tone-success"><BadgeCheck size={16} aria-hidden="true" /> {current.name} matches {plural(matched.length, 'entry', 'entries')}: {matched.map(describe).join(', ')}</span>
                        : <span className="ssh-check ssh-muted"><Minus size={16} aria-hidden="true" /> No entry matches {current.name}.{knownHostsName(host, 22) !== current.name ? ' The port is part of the name ssh looks up.' : ''}</span>
                )}
                {current && negated.length > 0 && <div className="ssh-meta">Excluded by a !pattern on {negated.map(describe).join(', ')}.</div>}
            </div>
        </section>
    )
}

const Results = memo(function Results({ items, errors, notices, hostResult, onConvert, onClear }) {
    const [page, setPage] = useState({ items: null, count: PAGE_SIZE })
    const count = page.items === items ? page.count : PAGE_SIZE
    const showLine = items.length > 1 || items.some(i => i.line > 1)
    const summary = summarize(items)
    return (
        <>
            <div aria-live="polite" className="ssh-summary">{summary && <span>Found {summary}.</span>}</div>
            {errors.length > 0 && (
                <StatusBanner tone="danger" title={errors.length === 1 ? 'Can’t read part of the input' : `Can’t read ${plural(errors.length, 'part')} of the input`}>
                    <ul className="ssh-list">
                        {errors.slice(0, 20).map((e, i) => <li key={i}>{e.line ? `${e.file ? `${e.file}, ` : ''}line ${e.line}: ` : ''}{e.message}</li>)}
                    </ul>
                    {errors.length > 20 && <div>… and {plural(errors.length - 20, 'more problem')}.</div>}
                </StatusBanner>
            )}
            {notices.map(n => <StatusBanner key={n} tone="info">{n}</StatusBanner>)}
            {items.slice(0, count).map((item) => {
                const match = hostResult?.matches.get(item.index)
                if (item.kind === 'pemPrivate') return <PemPrivateCard key={item.index} item={item} showLine={showLine} onConvert={onConvert} onClear={onClear} />
                if (item.kind === 'x509' || item.kind === 'unsupported') return <OtherCard key={item.index} item={item} showLine={showLine} />
                if (item.kind === 'privateKey' && !item.privateKey) {
                    return (
                        <section key={item.index} className="card ssh-card" aria-label="OpenSSH private key">
                            <SecretBanner onClear={onClear} />
                            <StatusBanner tone="danger" title="This OpenSSH private key can’t be read">{item.error}</StatusBanner>
                        </section>
                    )
                }
                return <KeyCard key={item.index} item={item} showLine={showLine} match={match} matchName={hostResult?.name} onConvert={onConvert} onClear={onClear} />
            })}
            {items.length > count && (
                <div className="ssh-more">
                    <span className="ssh-muted">Showing {count.toLocaleString('en-US')} of {items.length.toLocaleString('en-US')}.</span>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPage({ items, count: count + PAGE_SIZE })}>Show {Math.min(PAGE_SIZE, items.length - count)} more</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPage({ items, count: items.length })}>Show all</button>
                </div>
            )}
        </>
    )
})

const NO_ERRORS = []
const NO_ITEMS = []

function useInspection(text, files) {
    const debounced = useDebouncedValue(text, text.length > 100_000 ? 300 : 120)
    return useMemo(() => {
        if (files.length) {
            const items = []
            const errors = []
            const notices = []
            for (const file of files) {
                const result = inspectSsh(file.text, { fileName: file.name })
                const many = files.length > 1
                for (const item of result.items) items.push({ ...item, index: items.length, file: many ? file.name : null })
                errors.push(...result.errors.map(e => ({ ...e, file: many ? file.name : null })))
                notices.push(...result.notices)
                if (!result.items.length && !result.errors.length) errors.push({ line: null, file: file.name, message: `${file.name} is empty.` })
            }
            return { items, errors, notices }
        }
        return debounced.trim() ? inspectSsh(debounced) : null
    }, [files, debounced])
}

function InspectPanel({ text, setText, files, setFiles, onConvert }) {
    const toast = useToast()
    const result = useInspection(text, files)
    const items = result?.items ?? NO_ITEMS
    const errors = result?.errors ?? NO_ERRORS
    const knownItems = useMemo(() => items.filter(i => i.kind === 'known'), [items])
    const hostCheck = useHostCheck(knownItems)
    const hasInput = !!text.trim() || files.length > 0

    const clear = useCallback(() => {
        setText('')
        setFiles([])
    }, [setText, setFiles])

    const loadFiles = async (picked) => {
        try {
            const loaded = await readTextFiles(picked)
            setText('')
            setFiles(loaded)
        } catch (error) {
            toast.error(error?.message || String(error))
        }
    }

    return (
        <>
            <section className="card ssh-input">
                <Field
                    label="SSH key, certificate, authorized_keys or known_hosts"
                    labelAction={(
                        <button type="button" className="btn btn-ghost btn-sm" onClick={clear} disabled={!hasInput}>
                            <Trash2 size={14} aria-hidden="true" /> Clear
                        </button>
                    )}
                    hint="Everything is read in this tab: nothing is uploaded. Private keys are recognised, but only their public half is shown."
                >
                    <textarea
                        value={text}
                        onChange={(event) => {
                            setFiles([])
                            setText(event.target.value)
                        }}
                        placeholder={PLACEHOLDER}
                        spellCheck={false}
                        autoComplete="off"
                        autoCapitalize="off"
                        data-1p-ignore
                        data-lpignore="true"
                        className="ssh-textarea"
                    />
                </Field>
                {files.map(file => (
                    <div key={file.name} className="ssh-file">
                        <FileText size={16} aria-hidden="true" className="ssh-muted" />
                        <span className="ssh-file-label">{file.name}</span>
                        <span className="ssh-meta">{formatBytes(file.size)}</span>
                        <button type="button" className="icon-btn icon-btn-sm" aria-label={`Remove ${file.name}`} title="Remove file" onClick={() => setFiles(files.filter(f => f !== file))}>
                            <X size={14} aria-hidden="true" />
                        </button>
                    </div>
                ))}
                <FileDropZone
                    compact
                    multiple
                    maxSizeMB={MAX_FILE_BYTES / 1024 / 1024}
                    onFiles={loadFiles}
                    icon={FileKey2}
                    label="Drop files here or click to browse"
                    hint="id_ed25519.pub, id_rsa, *-cert.pub, authorized_keys, known_hosts, .pem"
                />
            </section>

            {!hasInput && (
                <EmptyState icon={KeyRound} title="Nothing to inspect yet">
                    Paste a public key, a certificate, an authorized_keys or known_hosts file, or drop files. You get the fingerprints and randomart exactly as ssh-keygen prints them.
                </EmptyState>
            )}

            {knownItems.length > 0 && <HostCheck items={knownItems} {...hostCheck} />}

            <Results items={items} errors={errors} notices={result?.notices ?? NO_ERRORS} hostResult={knownItems.length ? hostCheck.result : null} onConvert={onConvert} onClear={clear} />
        </>
    )
}

// ---------------------------------------------------------------------------
// Generate
// ---------------------------------------------------------------------------

function Elapsed({ since }) {
    const now = useNow()
    const seconds = Math.max(0, Math.floor((now - since) / 1000))
    return seconds > 0 ? <span> · {seconds} s</span> : null
}

function PassphraseFields({ passphrase, setPassphrase, repeat, setRepeat, hint }) {
    const [shown, setShown] = useState(false)
    const mismatch = repeat.length > 0 && passphrase !== repeat ? 'The passphrases don’t match.' : null
    const type = shown ? 'text' : 'password'
    return (
        <div className="ssh-passphrase">
            <Field
                label="Passphrase (optional)"
                hint={hint}
                labelAction={(
                    <button type="button" className="btn btn-ghost btn-sm" aria-pressed={shown} onClick={() => setShown(s => !s)}>
                        {shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />} {shown ? 'Hide' : 'Show'}
                    </button>
                )}
            >
                <input type={type} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete="new-password" spellCheck={false} data-1p-ignore data-lpignore="true" />
            </Field>
            {passphrase && (
                <Field label="Repeat the passphrase" error={mismatch}>
                    <input type={type} value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" spellCheck={false} data-1p-ignore data-lpignore="true" />
                </Field>
            )}
        </div>
    )
}

function GeneratedKeys({ result }) {
    const headingId = useId()
    const fp = useMemo(() => keyFingerprints(result.key, result.comment), [result])
    const base = result.fileName
    return (
        <>
            <section className="card ssh-card" aria-labelledby={headingId}>
                <CardHead
                    kickerText="New key pair"
                    titleText={result.comment || `${result.key.kind} key`}
                    headingId={headingId}
                    badges={(
                        <>
                            <span className="badge badge-primary">{result.key.label}</span>
                            <span className="badge">{result.key.bits}-bit</span>
                            <span className={`badge ${result.encrypted ? 'badge-success' : 'badge-warning'}`}>{result.encrypted ? `Passphrase protected · ${result.rounds} rounds` : 'No passphrase'}</span>
                            <span className="badge">made in {result.ms < 1000 ? `${Math.max(1, Math.round(result.ms))} ms` : `${(result.ms / 1000).toFixed(1)} s`}</span>
                        </>
                    )}
                />
                <OutputBlock
                    label="Public key"
                    text={`${result.publicLine}\n`}
                    fileName={`${base}.pub`}
                    hint={<>Add it to a server’s <code className="ssh-code">~/.ssh/authorized_keys</code>, or paste it into GitHub or GitLab.</>}
                />
                <OutputBlock
                    label="Private key (OpenSSH)"
                    text={result.privateKey}
                    fileName={base}
                    secret
                    hint={(
                        <>
                            Save it as <code className="ssh-code">~/.ssh/{base}</code> and run <code className="ssh-code">chmod 600 ~/.ssh/{base}</code>.{' '}
                            {result.encrypted
                                ? <>Change the passphrase later with <code className="ssh-code">ssh-keygen -p -f ~/.ssh/{base}</code>.</>
                                : <>To add a passphrase: <code className="ssh-code">ssh-keygen -p -f ~/.ssh/{base}</code>.</>}
                        </>
                    )}
                />
                <Fingerprints fp={fp} />
                <details className="ssh-details">
                    <summary>PEM and JWK</summary>
                    <div className="ssh-details-body">
                        {result.encrypted && <StatusBanner tone="warning">The passphrase only protects the OpenSSH private key: the PEM and JWK private keys below aren’t encrypted.</StatusBanner>}
                        <OutputBlock label="Public key · PEM (SubjectPublicKeyInfo)" text={result.spkiPem} fileName={`${base}.pub.pem`} mime="application/x-pem-file" />
                        <OutputBlock label="Private key · PEM (PKCS#8)" text={result.pkcs8Pem} fileName={`${base}.pem`} mime="application/x-pem-file" secret />
                        <OutputBlock label="Public key · JWK" text={result.publicJwk} fileName={`${base}.pub.jwk.json`} mime="application/json" />
                        <OutputBlock label="Private key · JWK" text={result.privateJwk} fileName={`${base}.jwk.json`} mime="application/json" secret />
                    </div>
                </details>
            </section>
            <p className="field-hint ssh-note">The keys exist only in this tab: they aren’t stored, and they’re gone when you reload or leave the page.</p>
        </>
    )
}

function sanitizeOptions(stored) {
    const o = stored && typeof stored === 'object' ? stored : {}
    return {
        algorithm: ALGORITHMS[o.algorithm] ? o.algorithm : DEFAULT_GENERATE.algorithm,
        curve: EC_CURVES.includes(o.curve) ? o.curve : DEFAULT_GENERATE.curve,
        bits: RSA_SIZES.includes(o.bits) ? o.bits : DEFAULT_GENERATE.bits,
    }
}

function GeneratePanel({ result, setResult }) {
    const [stored, setStored] = useLocalStorage('ssh-keys-generate', DEFAULT_GENERATE)
    const options = sanitizeOptions(stored)
    const update = (patch) => setStored({ ...options, ...patch })
    const [comment, setComment] = useState('')
    const [passphrase, setPassphrase] = useState('')
    const [repeat, setRepeat] = useState('')
    const [busy, setBusy] = useState(null) // { started, progress }
    const [error, setError] = useState(null)
    const [ed25519, setEd25519] = useState(null)

    useEffect(() => {
        let cancelled = false
        supportsEd25519().then((ok) => {
            if (!cancelled) setEd25519(ok)
        })
        return () => {
            cancelled = true
        }
    }, [])

    const webCrypto = !!globalThis.crypto?.subtle // missing on plain-http pages
    const algorithm = options.algorithm === 'ed25519' && ed25519 === false && webCrypto ? 'ecdsa' : options.algorithm
    const mismatch = passphrase.length > 0 && passphrase !== repeat
    const algorithmOptions = [
        { value: 'ed25519', label: 'Ed25519', disabled: ed25519 === false, title: ed25519 === false ? 'This browser can’t make Ed25519 keys' : 'Recommended: small, fast and secure' },
        { value: 'ecdsa', label: 'ECDSA', title: 'NIST curves, for systems that don’t take Ed25519' },
        { value: 'rsa', label: 'RSA', title: 'For old systems that only take RSA' },
    ]

    const generate = async () => {
        if (mismatch) return
        setBusy({ started: timestamp(), progress: null })
        setError(null)
        setResult(null)
        try {
            const keys = await generateSshKeyPair({
                algorithm,
                curve: options.curve,
                bits: options.bits,
                comment,
                passphrase,
                rounds: DEFAULT_KDF_ROUNDS,
                onProgress: (progress) => setBusy(b => (b ? { ...b, progress } : b)),
            })
            setResult(keys)
        } catch (e) {
            setError(e?.message || String(e))
        } finally {
            setBusy(null)
        }
    }

    const description = algorithm === 'rsa'
        ? `RSA ${options.bits}-bit with exponent 65537. Use it only where Ed25519 isn’t accepted.`
        : algorithm === 'ecdsa'
            ? `ECDSA on the ${options.curve} curve (ecdsa-sha2-nistp${options.curve.slice(2)}).`
            : 'Ed25519: the default of ssh-keygen and the best choice for nearly every server and Git host.'

    return (
        <>
            <section className="card ssh-generate">
                <div className="ssh-generate-row">
                    <div>
                        <div className="field-label" aria-hidden="true">Key type</div>
                        <SegmentedControl ariaLabel="Key type" options={algorithmOptions} value={algorithm} onChange={(value) => update({ algorithm: value })} disabled={!!busy} />
                    </div>
                    {algorithm === 'ecdsa' && (
                        <div>
                            <div className="field-label" aria-hidden="true">Curve</div>
                            <SegmentedControl ariaLabel="Curve" options={EC_CURVES} value={options.curve} onChange={(curve) => update({ curve })} disabled={!!busy} />
                        </div>
                    )}
                    {algorithm === 'rsa' && (
                        <div>
                            <div className="field-label" aria-hidden="true">Key size</div>
                            <SegmentedControl ariaLabel="Key size" options={RSA_SIZES.map(bits => ({ value: bits, label: `${bits}-bit` }))} value={options.bits} onChange={(bits) => update({ bits })} disabled={!!busy} />
                        </div>
                    )}
                </div>
                <div className="field-hint ssh-tight">{description}</div>
                {!webCrypto && (
                    <StatusBanner tone="warning" title="Key generation needs WebCrypto">
                        Browsers only offer it on HTTPS and localhost pages. Open this page over HTTPS, or run <code className="ssh-code">ssh-keygen -t ed25519</code>.
                    </StatusBanner>
                )}
                {webCrypto && ed25519 === false && (
                    <StatusBanner tone="warning" title="This browser can’t make Ed25519 keys">
                        Its WebCrypto has no Ed25519 yet (Chrome 137, Firefox 129 and Safari 17 have it). Choose ECDSA or RSA, or run <code className="ssh-code">ssh-keygen -t ed25519</code>.
                    </StatusBanner>
                )}
                <div className="ssh-generate-fields">
                    <Field label="Comment" hint="Usually who or what the key is for. ssh-keygen uses user@host.">
                        <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="you@example.com" spellCheck={false} autoComplete="off" />
                    </Field>
                    <PassphraseFields
                        passphrase={passphrase}
                        setPassphrase={(value) => {
                            setPassphrase(value)
                            if (!value) setRepeat('')
                        }}
                        repeat={repeat}
                        setRepeat={setRepeat}
                        hint={`Encrypts the OpenSSH private key like ssh-keygen does (bcrypt with ${DEFAULT_KDF_ROUNDS} rounds, AES-256-CTR).`}
                    />
                </div>
                <div className="ssh-generate-actions">
                    <button type="button" className="btn btn-primary" onClick={generate} disabled={!!busy || mismatch || !webCrypto}>
                        {busy ? <Spinner size={16} aria-hidden="true" /> : <KeyRound size={16} aria-hidden="true" />}
                        {busy ? 'Generating…' : 'Generate key pair'}
                    </button>
                </div>
            </section>

            {busy && (
                <div aria-live="polite">
                    <StatusBanner tone="info" icon={Spinner} title={<>Generating{busy.progress !== null ? ` · encrypting ${Math.round(busy.progress * 100)}%` : ''}<Elapsed since={busy.started} /></>}>
                        {algorithm === 'rsa' && options.bits >= 4096 ? 'A 4096-bit RSA key can take several seconds.' : 'This takes a moment.'} The page stays responsive.
                    </StatusBanner>
                </div>
            )}
            {error && <StatusBanner tone="danger" title="The key wasn’t generated">{error}</StatusBanner>}
            {!result && !busy && !error && (
                <EmptyState icon={KeyRound} title="No key yet">
                    Pick a type and generate. The key pair is made on this device with WebCrypto and never leaves it.
                </EmptyState>
            )}
            {result && <GeneratedKeys result={result} />}
        </>
    )
}

// ---------------------------------------------------------------------------
// Convert
// ---------------------------------------------------------------------------

function classifyForConvert(text) {
    if (!text.trim()) return null
    const { items, errors } = inspectSsh(text)
    const privateItem = items.find(i => i.kind === 'pemPrivate' || (i.kind === 'jwk' && i.private))
    if (privateItem) {
        if (privateItem.kind === 'pemPrivate' && privateItem.encrypted) return { error: 'This private key is encrypted. Decrypt it first (openssl pkey -in key.pem -out plain.pem), or convert it with ssh-keygen -p -f key.pem, which asks for the passphrase.' }
        if (privateItem.kind === 'pemPrivate' && !['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY'].includes(privateItem.label)) return { error: `${privateItem.label} blocks can’t be converted. DSA keys are obsolete: make a new Ed25519 key instead.` }
        return { mode: 'private', source: privateItem.kind === 'jwk' ? 'JWK' : privateItem.label }
    }
    const keyItem = items.find(i => itemKey(i))
    if (keyItem) return { mode: 'public', item: keyItem, more: items.filter(i => itemKey(i)).length - 1 }
    if (errors.length) return { error: errors[0].message }
    const other = items[0]
    return { error: other?.message ?? (other?.kind === 'x509' ? 'X.509 certificates aren’t SSH keys.' : 'No key found.') }
}

function PublicConversions({ item, comment, more }) {
    const key = itemKey(item)
    const originalComment = item.kind === 'privateKey' ? item.privateKey.comment : item.comment
    const finalComment = comment.trim() || originalComment || ''
    const base = fileBase(key)
    const outputs = useMemo(() => {
        const problem = conversionProblem(key)
        const out = { line: `${formatPublicKeyLine(key, finalComment)}\n`, rfc4716: formatRfc4716(key, finalComment), problem }
        if (!problem) {
            out.spki = pemEncode('PUBLIC KEY', keyToSpki(key))
            if (key.info.family === 'rsa') out.pkcs1 = pemEncode('RSA PUBLIC KEY', keyToPkcs1(key))
            const { jwk, reason } = keyToJwk(key)
            out.jwk = jwk ? `${JSON.stringify(jwk, null, 2)}\n` : null
            out.jwkReason = reason
        }
        return out
    }, [key, finalComment])
    const fp = useMemo(() => keyFingerprints(key, finalComment || null), [key, finalComment])
    const certified = key.certificate
    return (
        <section className="card ssh-card" aria-label="Converted public key">
            <div className="ssh-badges">
                <span className="badge badge-primary">{key.label}</span>
                <span className="badge">{key.bits}-bit</span>
                <span className="badge">from {kicker(item, { showLine: false })}</span>
            </div>
            {more > 0 && <StatusBanner tone="info">The input has {plural(more + 1, 'key')}: the first one is converted.</StatusBanner>}
            {item.kind === 'privateKey' && <StatusBanner tone="info">This is already an OpenSSH private key: here are the forms of its public key.</StatusBanner>}
            {certified && <StatusBanner tone="info">This is a certificate: the PEM, JWK and RFC 4716 forms hold the key it certifies, without the certificate.</StatusBanner>}
            {outputs.problem && <StatusBanner tone="info">{outputs.problem}</StatusBanner>}
            <OutputBlock label="OpenSSH" text={outputs.line} fileName={`${base}${certified ? '-cert' : ''}.pub`} />
            {outputs.spki && <OutputBlock label="PEM (SubjectPublicKeyInfo)" text={outputs.spki} fileName={`${base}.pub.pem`} mime="application/x-pem-file" hint="What ssh-keygen -e -m PKCS8 writes; OpenSSL, Java and WebCrypto read it." />}
            {outputs.pkcs1 && <OutputBlock label="PEM (PKCS#1)" text={outputs.pkcs1} fileName={`${base}.pkcs1.pem`} mime="application/x-pem-file" hint="What ssh-keygen -e -m PEM writes." />}
            {outputs.jwk && <OutputBlock label="JWK" text={outputs.jwk} fileName={`${base}.pub.jwk.json`} mime="application/json" />}
            {!outputs.problem && !outputs.jwk && <div className="ssh-muted">{outputs.jwkReason}</div>}
            {!certified && <OutputBlock label="RFC 4716 (SSH2)" text={outputs.rfc4716} fileName={`${base}.ssh2.pub`} hint="What ssh-keygen -e writes, for PuTTY and commercial SSH servers." />}
            <Fingerprints fp={fp} />
        </section>
    )
}

function ConvertPanel({ text, setText }) {
    const [comment, setComment] = useState('')
    const [passphrase, setPassphrase] = useState('')
    const [repeat, setRepeat] = useState('')
    const [busy, setBusy] = useState(null)
    const [conversion, setConversion] = useState({ input: null, result: null, error: null })
    const debounced = useDebouncedValue(text, 150)
    const parsed = useMemo(() => classifyForConvert(debounced), [debounced])
    const current = conversion.input === text ? conversion : { result: null, error: null }
    const mismatch = passphrase.length > 0 && passphrase !== repeat

    const convert = async () => {
        if (mismatch) return
        const input = text
        setBusy({ progress: null })
        try {
            const result = await convertPrivateKey(input, { comment, passphrase, rounds: DEFAULT_KDF_ROUNDS, onProgress: (progress) => setBusy({ progress }) })
            setConversion({ input, result, error: null })
        } catch (error) {
            setConversion({ input, result: null, error: error?.message || String(error) })
        } finally {
            setBusy(null)
        }
    }

    const isPrivate = parsed?.mode === 'private'
    return (
        <>
            <section className="card ssh-input">
                <Field
                    label="Key to convert"
                    labelAction={(
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setText('')} disabled={!text}>
                            <Trash2 size={14} aria-hidden="true" /> Clear
                        </button>
                    )}
                    hint="An OpenSSH public key, a PEM (PUBLIC KEY or RSA PUBLIC KEY), JWK or RFC 4716 public key, or a PEM private key (PKCS#8, RSA or EC) or private JWK to turn into an OpenSSH private key."
                >
                    <textarea
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        placeholder={'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI…\n\n-----BEGIN PUBLIC KEY-----\n…\n\n-----BEGIN PRIVATE KEY-----\n…'}
                        spellCheck={false}
                        autoComplete="off"
                        autoCapitalize="off"
                        data-1p-ignore
                        data-lpignore="true"
                        className="ssh-textarea"
                    />
                </Field>
                <div className="ssh-generate-fields">
                    <Field label="Comment" hint={isPrivate ? 'Stored in the OpenSSH key, like ssh-keygen -C.' : 'Leave it empty to keep the key’s own comment.'}>
                        <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="you@example.com" spellCheck={false} autoComplete="off" />
                    </Field>
                    {isPrivate && (
                        <PassphraseFields
                            passphrase={passphrase}
                            setPassphrase={(value) => {
                                setPassphrase(value)
                                if (!value) setRepeat('')
                            }}
                            repeat={repeat}
                            setRepeat={setRepeat}
                            hint={`Encrypts the OpenSSH private key (bcrypt with ${DEFAULT_KDF_ROUNDS} rounds, AES-256-CTR).`}
                        />
                    )}
                </div>
                {isPrivate && (
                    <div className="ssh-generate-actions">
                        <button type="button" className="btn btn-primary" onClick={convert} disabled={!!busy || mismatch}>
                            {busy ? <Spinner size={16} aria-hidden="true" /> : <ArrowRightLeft size={16} aria-hidden="true" />}
                            {busy ? `Converting${busy.progress !== null ? ` · ${Math.round(busy.progress * 100)}%` : '…'}` : 'Convert to an OpenSSH private key'}
                        </button>
                    </div>
                )}
            </section>

            {!text.trim() && (
                <EmptyState icon={ArrowRightLeft} title="Nothing to convert yet">
                    Paste a key above. Public keys convert as you type; private keys convert when you ask, on this device.
                </EmptyState>
            )}
            {parsed?.error && <StatusBanner tone="danger" title="Can’t convert this">{parsed.error}</StatusBanner>}
            {isPrivate && <SecretBanner>A private key ({parsed.source}). It stays in this tab: nothing is uploaded or stored. Its converted form is hidden until you choose to show it.</SecretBanner>}
            {isPrivate && current.error && <StatusBanner tone="danger" title="The key wasn’t converted">{current.error}</StatusBanner>}
            {isPrivate && current.result && <ConvertedPrivate result={current.result} />}
            {parsed?.mode === 'public' && <PublicConversions item={parsed.item} comment={comment} more={parsed.more} />}
        </>
    )
}

function ConvertedPrivate({ result }) {
    const fp = useMemo(() => keyFingerprints(result.key, result.comment), [result])
    const base = fileBase(result.key)
    return (
        <section className="card ssh-card" aria-label="Converted private key">
            <div className="ssh-badges">
                <span className="badge badge-primary">{result.key.label}</span>
                <span className="badge">{result.key.bits}-bit</span>
                <span className="badge">from {result.source}</span>
                <span className={`badge ${result.encrypted ? 'badge-success' : 'badge-warning'}`}>{result.encrypted ? 'Passphrase protected' : 'No passphrase'}</span>
            </div>
            <OutputBlock label="Private key (OpenSSH)" text={result.privateKey} fileName={base} secret hint={<>Save it as <code className="ssh-code">~/.ssh/{base}</code> and run <code className="ssh-code">chmod 600 ~/.ssh/{base}</code>.</>} />
            <OutputBlock label="Public key" text={`${result.publicLine}\n`} fileName={`${base}.pub`} />
            <Fingerprints fp={fp} />
        </section>
    )
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

// What the AI assistant gets: public keys and fingerprints only, never private material
function aiContext(text, files) {
    const sources = files.length ? files : [{ name: null, text }]
    const lines = []
    const keys = []
    for (const source of sources) {
        const { items, errors } = inspectSsh(source.text, { fileName: source.name })
        for (const item of items.slice(0, 100)) {
            const key = itemKey(item)
            if (!key) {
                lines.push(`${item.kind === 'pemPrivate' ? 'PEM private key' : item.label}: withheld`)
                continue
            }
            const fp = keyFingerprints(key, keygenComment(item))
            keys.push(formatPublicKeyLine(key, item.kind === 'privateKey' ? '' : item.comment))
            const extra = item.kind === 'authorized' && item.options.length ? `; options ${item.optionsText}` : item.kind === 'known' ? `; hosts ${item.hosts.hashed ? '(hashed)' : item.hosts.text}${item.marker ? ` @${item.marker}` : ''}` : ''
            lines.push(`${item.kind === 'privateKey' ? 'Private key (public half)' : item.kind}: ${fp.line}${extra}`)
        }
        for (const e of errors.slice(0, 20)) lines.push(`Error on line ${e.line}: ${e.message}`)
    }
    return { input: keys.join('\n'), output: lines.join('\n') }
}

export default function SshKeys() {
    const [storedTab, setTab] = useLocalStorage('ssh-keys-tab', 'inspect')
    const tab = TAB_VALUES.has(storedTab) ? storedTab : 'inspect'
    const [text, setText] = useState('')
    const [files, setFiles] = useState([])
    const [convertText, setConvertText] = useState('')
    const [generated, setGenerated] = useState(null)
    const toast = useToast()

    useSmartInput({ input: () => {}, mode: () => {} }, {
        onInject: ({ input, mode }) => {
            if (typeof input !== 'string') return
            if (mode === 'convert') {
                setConvertText(input)
                setTab('convert')
                return
            }
            setFiles([])
            setText(input)
            setTab('inspect')
        },
    })

    // Keys, authorized_keys or known_hosts files handed over by Smart Drop or "Open with"
    useIncomingFiles('/ssh-keys', async (incoming) => {
        try {
            const loaded = await readTextFiles(incoming)
            setText('')
            setFiles(loaded)
            setTab('inspect')
        } catch (error) {
            toast.error(error?.message || String(error))
        }
    })

    const openConvert = useCallback((value) => {
        setConvertText(value)
        setTab('convert')
    }, [setTab])

    useRegisterAIContext({
        tool: 'SSH Key Inspector & Generator',
        getContext: () => (tab === 'inspect' ? aiContext(text, files) : {}),
        suggestedPrompts: [
            'Explain these authorized_keys options',
            'Is this key type still a good choice?',
            'How do I trust this host certificate?',
            'Why would ssh refuse this key?',
        ],
    })

    return (
        <div className="page page-medium">
            <ToolHeader />
            <SegmentedControl ariaLabel="Mode" options={TABS} value={tab} onChange={setTab} className="ssh-tabs" />
            {tab === 'inspect' && <InspectPanel text={text} setText={setText} files={files} setFiles={setFiles} onConvert={openConvert} />}
            {tab === 'generate' && <GeneratePanel result={generated} setResult={setGenerated} />}
            {tab === 'convert' && <ConvertPanel text={convertText} setText={setConvertText} />}
            <p className="field-hint ssh-privacy">
                <Server size={12} aria-hidden="true" /> Everything on this page runs in your browser. Keys are never uploaded or stored.
            </p>
        </div>
    )
}
