// SSH public keys, certificates, authorized_keys and known_hosts, decoded
// locally. Nothing here touches the network.
//
//   inspectSsh(text, { fileName })   → { items, errors, notices }: every key,
//                                      certificate, authorized_keys or
//                                      known_hosts entry, OpenSSH private key
//                                      (described, never exposed), PEM or JWK
//                                      public key in the input
//   keyFingerprints(key, comment)    → the `ssh-keygen -l` line, SHA256 and MD5
//                                      fingerprints and the `ssh-keygen -lv`
//                                      randomart
//   findKnownHostMatches(...)        → which known_hosts entries match a host
//   keyToSpki / keyToPkcs1 / keyToJwk / formatPublicKeyLine / formatRfc4716,
//   keyFromSpki / keyFromJwk         → conversions between OpenSSH, PEM and JWK
//   verifyCertificateSignature(cert) → checks a certificate's CA signature
//
// The formats and checks follow OpenSSH 9.x (sshkey.c, authfile.c, hostfile.c,
// auth-options.c, ssh-keygen.c and PROTOCOL.certkeys), so fingerprints,
// randomart and certificate fields read exactly as ssh-keygen prints them.
import { md5 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64ToBytes, bytesToBase64 } from './base64.js'
import { base64UrlToBytes, bytesToBase64Url, bytesToHex, concatBytes } from './encoding.js'
import { pkcs1ToSpki } from './pem.js'
import { parsePublicKeyInfo, startOfLocalDay } from './x509.js'
import { hmac } from './digest.js'

export class SshFormatError extends Error {
    constructor(message) {
        super(message)
        this.name = 'SshFormatError'
    }
}

const plural = (n, word, words = `${word}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? word : words}`
const utf8 = new TextDecoder('utf-8')
const utf8Strict = new TextDecoder('utf-8', { fatal: true })
const utf8Encoder = new TextEncoder()
const fail = (message) => {
    throw new SshFormatError(message)
}

/** Largest input inspected (text). known_hosts files with thousands of hosts are a few hundred KB. */
export const MAX_INPUT_CHARS = 4 * 1024 * 1024
/** Entries decoded at most; the rest of a huge file is skipped with a notice. */
export const MAX_ITEMS = 10_000
/** OpenSSH's limit for one big number (SSHBUF_MAX_BIGNUM): 16384 bits. */
const MAX_BIGNUM_BYTES = 16384 / 8
/** OpenSSH refuses certificates with more principals than this (SSHKEY_CERT_MAX_PRINCIPALS). */
const MAX_PRINCIPALS = 256

// ---------------------------------------------------------------------------
// Wire format (RFC 4251 §5): uint32 lengths, strings, mpints
// ---------------------------------------------------------------------------

/** Reads SSH wire-format data, checking every length against the bytes really there. */
export class SshReader {
    constructor(bytes, what = 'The key data') {
        this.bytes = bytes
        this.pos = 0
        this.what = what
    }

    get remaining() {
        return this.bytes.length - this.pos
    }

    need(count, field) {
        if (count > this.remaining) {
            fail(`${this.what} is cut off: ${field} needs ${plural(count, 'byte')}, but ${this.remaining === 0 ? 'nothing is' : `only ${plural(this.remaining, 'byte')} ${this.remaining === 1 ? 'is' : 'are'}`} left.`)
        }
    }

    u8(field = 'a byte') {
        this.need(1, field)
        return this.bytes[this.pos++]
    }

    u32(field = 'a number') {
        this.need(4, field)
        const b = this.bytes
        const p = this.pos
        this.pos += 4
        return b[p] * 0x1000000 + ((b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3])
    }

    /** uint64 as a BigInt. */
    u64(field = 'a number') {
        const high = this.u32(field)
        const low = this.u32(field)
        return (BigInt(high) << 32n) | BigInt(low)
    }

    string(field = 'a string') {
        const length = this.u32(`the length of ${field}`)
        if (length > this.remaining) {
            fail(`${this.what} is cut off or damaged: ${field} should be ${plural(length, 'byte')} long, but only ${plural(this.remaining, 'byte')} ${this.remaining === 1 ? 'is' : 'are'} left.`)
        }
        const out = this.bytes.subarray(this.pos, this.pos + length)
        this.pos += length
        return out
    }

    /** An ASCII name (key type, curve, cipher…). */
    name(field = 'a name') {
        const bytes = this.string(field)
        let text
        try {
            text = utf8Strict.decode(bytes)
        } catch {
            fail(`${this.what} is damaged: ${field} isn’t text.`)
        }
        if (!text) fail(`${this.what} is damaged: ${field} is empty.`)
        if (!/^[\x21-\x7e]+$/.test(text)) fail(`${this.what} is damaged: ${field} has characters that can’t be in a name.`)
        return text
    }

    /** Free text (comments, key IDs, principals): UTF-8, invalid bytes become U+FFFD. */
    text(field = 'a string') {
        return utf8.decode(this.string(field))
    }

    /** A non-negative mpint, as its magnitude (big-endian, no leading zeros). */
    mpint(field = 'a number') {
        const raw = this.string(field)
        if (raw.length && raw[0] & 0x80) fail(`${this.what} is damaged: ${field} is negative.`)
        let i = 0
        while (i < raw.length && raw[i] === 0) i++
        const magnitude = raw.subarray(i)
        if (magnitude.length > MAX_BIGNUM_BYTES) fail(`${this.what} has a number larger than 16384 bits, which OpenSSH refuses.`)
        return magnitude
    }

    end(what = this.what) {
        if (this.remaining) fail(`${what} has ${plural(this.remaining, 'unexpected byte')} at the end.`)
    }
}

/** Builds SSH wire-format data. */
export class SshWriter {
    constructor() {
        this.parts = []
    }

    raw(bytes) {
        this.parts.push(bytes)
        return this
    }

    u8(value) {
        return this.raw(Uint8Array.of(value & 0xff))
    }

    u32(value) {
        const out = new Uint8Array(4)
        new DataView(out.buffer).setUint32(0, value >>> 0)
        return this.raw(out)
    }

    u64(value) {
        const out = new Uint8Array(8)
        new DataView(out.buffer).setBigUint64(0, BigInt(value))
        return this.raw(out)
    }

    string(value) {
        const bytes = typeof value === 'string' ? utf8Encoder.encode(value) : value
        return this.u32(bytes.length).raw(bytes)
    }

    /** mpint from an unsigned big-endian magnitude (leading zeros are dropped, a sign byte added). */
    mpint(magnitude) {
        let i = 0
        while (i < magnitude.length && magnitude[i] === 0) i++
        const trimmed = magnitude.subarray(i)
        return this.string(trimmed.length && trimmed[0] & 0x80 ? concatBytes(Uint8Array.of(0), trimmed) : trimmed)
    }

    bytes() {
        return concatBytes(...this.parts)
    }
}

export const encodeSshString = (value) => new SshWriter().string(value).bytes()

// ---------------------------------------------------------------------------
// Key types and curves
// ---------------------------------------------------------------------------

// label: what ssh-keygen prints (sshkey_type); kind: a friendly name
const PLAIN_TYPES = {
    'ssh-ed25519': { family: 'ed25519', label: 'ED25519', kind: 'Ed25519' },
    'sk-ssh-ed25519@openssh.com': { family: 'ed25519', label: 'ED25519-SK', kind: 'Ed25519 security key', sk: true },
    'ecdsa-sha2-nistp256': { family: 'ecdsa', label: 'ECDSA', kind: 'ECDSA P-256', curve: 'nistp256' },
    'ecdsa-sha2-nistp384': { family: 'ecdsa', label: 'ECDSA', kind: 'ECDSA P-384', curve: 'nistp384' },
    'ecdsa-sha2-nistp521': { family: 'ecdsa', label: 'ECDSA', kind: 'ECDSA P-521', curve: 'nistp521' },
    'sk-ecdsa-sha2-nistp256@openssh.com': { family: 'ecdsa', label: 'ECDSA-SK', kind: 'ECDSA P-256 security key', curve: 'nistp256', sk: true },
    'ssh-rsa': { family: 'rsa', label: 'RSA', kind: 'RSA' },
    'ssh-dss': { family: 'dsa', label: 'DSA', kind: 'DSA' },
}

const CERT_SUFFIX = '-cert-v01@openssh.com'
const certTypeName = (plain) => (plain.endsWith('@openssh.com') ? plain.replace(/@openssh\.com$/, CERT_SUFFIX) : `${plain}${CERT_SUFFIX}`)

/** Every key type OpenSSH 9 reads, certificates included: name → { family, label, kind, curve?, sk?, cert, plain }. */
export const KEY_TYPES = Object.fromEntries(Object.entries(PLAIN_TYPES).flatMap(([name, info]) => [
    [name, { ...info, name, plain: name, cert: false }],
    [certTypeName(name), { ...info, name: certTypeName(name), plain: name, cert: true, label: `${info.label}-CERT`, kind: `${info.kind} certificate` }],
]))

// Key types seen in the wild that OpenSSH doesn't read (or no longer reads)
const OTHER_TYPES = {
    'ssh-ed448': 'Ed448 keys aren’t supported by OpenSSH.',
    'ssh-xmss@openssh.com': 'XMSS keys are experimental and not built into OpenSSH by default.',
    'ssh-xmss-cert-v01@openssh.com': 'XMSS keys are experimental and not built into OpenSSH by default.',
    'ssh-rsa-cert-v00@openssh.com': 'Version 00 certificates were removed in OpenSSH 7.6. Sign the key again to get a v01 certificate.',
    'ssh-dss-cert-v00@openssh.com': 'Version 00 certificates were removed in OpenSSH 7.6. Sign the key again to get a v01 certificate.',
    'x509v3-ssh-rsa': 'X.509 certificate keys come from PKIX-SSH, not OpenSSH.',
    'x509v3-sign-rsa': 'X.509 certificate keys come from PKIX-SSH, not OpenSSH.',
    'x509v3-ssh-dss': 'X.509 certificate keys come from PKIX-SSH, not OpenSSH.',
    'x509v3-ecdsa-sha2-nistp256': 'X.509 certificate keys come from PKIX-SSH, not OpenSSH.',
    'rsa-sha2-256': '“rsa-sha2-256” is a signature algorithm, not a key type: RSA keys are written as ssh-rsa.',
    'rsa-sha2-512': '“rsa-sha2-512” is a signature algorithm, not a key type: RSA keys are written as ssh-rsa.',
}

const hex = (h) => BigInt(`0x${h}`)
// Short Weierstrass curves y² = x³ − 3x + b over GF(p), for the on-curve check
export const CURVES = {
    nistp256: {
        name: 'P-256', aliases: 'prime256v1, secp256r1', bits: 256, size: 32, hash: 'SHA-256', jwk: 'P-256',
        oid: Uint8Array.of(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07),
        p: hex('ffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
        b: hex('5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b'),
    },
    nistp384: {
        name: 'P-384', aliases: 'secp384r1', bits: 384, size: 48, hash: 'SHA-384', jwk: 'P-384',
        oid: Uint8Array.of(0x2b, 0x81, 0x04, 0x00, 0x22),
        p: hex('fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffff'),
        b: hex('b3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef'),
    },
    nistp521: {
        name: 'P-521', aliases: 'secp521r1', bits: 521, size: 66, hash: 'SHA-512', jwk: 'P-521',
        oid: Uint8Array.of(0x2b, 0x81, 0x04, 0x00, 0x23),
        p: (1n << 521n) - 1n,
        b: hex('0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00'),
    },
}
const CURVE_BY_NAME = Object.fromEntries(Object.entries(CURVES).map(([id, c]) => [c.name, id]))

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

export const equalBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

const bytesToBigInt = (bytes) => (bytes.length ? BigInt(`0x${bytesToHex(bytes)}`) : 0n)

/** Number of significant bits of an unsigned big-endian magnitude. */
export function bitLength(bytes) {
    let i = 0
    while (i < bytes.length && bytes[i] === 0) i++
    if (i === bytes.length) return 0
    return (bytes.length - i - 1) * 8 + (32 - Math.clz32(bytes[i]))
}

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Strict standard Base64, as OpenSSH reads key data (padding required). */
export function decodeKeyBase64(text, what = 'The key data') {
    const bad = /[^A-Za-z0-9+/=]/.exec(text)
    if (bad) fail(`${what} has “${bad[0]}”, which isn’t a Base64 character.`)
    if (!STRICT_BASE64.test(text)) fail(`${what} isn’t complete Base64: part of it may be missing, or its “=” padding.`)
    return base64ToBytes(text)
}

const base64NoPad = (bytes) => bytesToBase64(bytes).replace(/=+$/, '')

// ---------------------------------------------------------------------------
// Public key blobs and certificates
// ---------------------------------------------------------------------------

function validatePoint(point, curveId, what) {
    const curve = CURVES[curveId]
    if (point[0] !== 0x04) fail(`${what}: the EC point isn’t in uncompressed form, which is the only form SSH uses.`)
    if (point.length !== 1 + 2 * curve.size) fail(`${what}: a ${curve.name} point has ${1 + 2 * curve.size} bytes, this one ${point.length}.`)
    const { p, b } = curve
    const x = bytesToBigInt(point.subarray(1, 1 + curve.size))
    const y = bytesToBigInt(point.subarray(1 + curve.size))
    const onCurve = x < p && y < p && (y * y) % p === ((((x * x) % p) * x - 3n * x + b) % p + p) % p
    if (!onCurve) fail(`${what}: the EC point isn’t on the ${curve.name} curve.`)
    // sshkey_ec_validate_public: both coordinates must be longer than half the order
    const half = Math.floor(curve.bits / 2)
    if (bitLength(point.subarray(1, 1 + curve.size)) <= half || bitLength(point.subarray(1 + curve.size)) <= half) {
        fail(`${what}: the EC point is invalid (OpenSSH rejects it).`)
    }
}

function readKeyFields(r, info) {
    const fields = {}
    switch (info.family) {
        case 'rsa':
            fields.e = r.mpint('the RSA exponent')
            fields.n = r.mpint('the RSA modulus')
            if (!fields.e.length || !fields.n.length) fail(`${r.what}: the RSA numbers can’t be zero.`)
            break
        case 'dsa':
            fields.p = r.mpint('the DSA prime p')
            fields.q = r.mpint('the DSA prime q')
            fields.g = r.mpint('the DSA generator g')
            fields.y = r.mpint('the DSA public value y')
            break
        case 'ecdsa': {
            const curveName = r.name('the curve name')
            if (curveName !== info.curve) fail(`${r.what}: the key type is ${info.name}, but its curve is “${curveName}”.`)
            fields.point = r.string('the EC point')
            validatePoint(fields.point, info.curve, r.what)
            break
        }
        case 'ed25519':
            fields.pk = r.string('the Ed25519 key')
            if (fields.pk.length !== 32) fail(`${r.what}: an Ed25519 key has 32 bytes, this one ${fields.pk.length}.`)
            break
        default:
            break
    }
    if (info.sk) fields.application = r.text('the security key application')
    return fields
}

function keyBits(info, fields) {
    switch (info.family) {
        case 'rsa':
            return bitLength(fields.n)
        case 'dsa':
            return bitLength(fields.p)
        case 'ecdsa':
            return CURVES[info.curve].bits
        default:
            return 256
    }
}

const CRITICAL_OPTIONS = {
    'force-command': { value: true, description: 'Forced command: runs instead of whatever the client asks for' },
    'source-address': { value: true, description: 'Only accepted from these addresses (CIDR list)' },
    'verify-required': { value: false, description: 'The security key must verify the user (PIN or biometrics)' },
}
const EXTENSIONS = {
    'no-touch-required': 'The security key doesn’t need a touch',
    'permit-X11-forwarding': 'X11 forwarding',
    'permit-agent-forwarding': 'Agent forwarding',
    'permit-port-forwarding': 'Port forwarding',
    'permit-pty': 'Terminal (PTY)',
    'permit-user-rc': 'Runs ~/.ssh/rc',
}

function readCertOptions(bytes, critical) {
    const what = critical ? 'The certificate’s critical options' : 'The certificate’s extensions'
    const r = new SshReader(bytes, what)
    const out = []
    while (r.remaining) {
        const name = r.text('an option name')
        const data = r.string(`the value of “${name}”`)
        const option = { name, value: null, known: false, description: null, problem: null, data }
        const known = critical ? CRITICAL_OPTIONS[name] : EXTENSIONS[name] ? { value: false, description: EXTENSIONS[name] } : null
        if (known) {
            option.known = true
            option.description = known.description
            if (known.value) {
                try {
                    const inner = new SshReader(data, `The value of ${name}`)
                    option.value = inner.text('the value')
                    inner.end()
                } catch (error) {
                    option.problem = error.message
                }
            } else if (data.length) {
                option.problem = `“${name}” should have no value, but has ${plural(data.length, 'byte')}.`
            }
        } else if (data.length) {
            option.value = `${bytesToHex(data.subarray(0, 64))}${data.length > 64 ? '…' : ''}`
        }
        out.push(option)
    }
    return out
}

function readPrincipals(bytes) {
    const r = new SshReader(bytes, 'The certificate’s principals')
    const out = []
    while (r.remaining) {
        if (out.length >= MAX_PRINCIPALS) fail(`The certificate has more than ${MAX_PRINCIPALS} principals, which OpenSSH refuses.`)
        out.push(r.text('a principal'))
    }
    return out
}

/** Signature blob: { type, blob, flags?, counter? } (flags and counter for security keys). */
export function parseSignatureBlob(bytes) {
    const r = new SshReader(bytes, 'The signature')
    const type = r.name('the signature type')
    const blob = r.string('the signature')
    const out = { type, blob }
    if (type.startsWith('sk-')) {
        out.flags = r.u8('the security key flags')
        out.counter = r.u32('the security key counter')
    }
    r.end()
    return out
}

function readCertificate(r, blob) {
    const serial = r.u64('the serial number')
    const typeNumber = r.u32('the certificate type')
    if (typeNumber !== 1 && typeNumber !== 2) fail(`Unknown certificate type ${typeNumber}: 1 is a user certificate and 2 a host certificate.`)
    const keyId = r.text('the key ID')
    const principals = readPrincipals(r.string('the principals'))
    const validAfter = r.u64('the start of the validity period')
    const validBefore = r.u64('the end of the validity period')
    const critical = readCertOptions(r.string('the critical options'), true)
    const extensions = readCertOptions(r.string('the extensions'), false)
    r.string('the reserved field')
    const caBlob = r.string('the CA key')
    const signedLength = r.pos
    const signatureBytes = r.string('the signature')
    const caKey = parsePublicKeyBlob(caBlob, { what: 'The CA key', allowCertificate: false })
    const signature = parseSignatureBlob(signatureBytes)
    return {
        serial,
        type: typeNumber === 1 ? 'user' : 'host',
        keyId,
        principals,
        validAfter,
        validBefore,
        critical,
        extensions,
        caKey,
        signatureType: signature.type,
        signature,
        signedData: blob.subarray(0, signedLength),
    }
}

function unknownTypeMessage(type) {
    if (OTHER_TYPES[type]) return OTHER_TYPES[type]
    return `“${type.length > 60 ? `${type.slice(0, 60)}…` : type}” isn’t a key type OpenSSH knows.`
}

/**
 * Decodes a public key or certificate blob (the Base64 part of a key line).
 * @returns {{ type, info, label, kind, bits, fields, blob, plainBlob, certificate, warnings }}
 *   plainBlob is the key without its certificate: what fingerprints cover.
 */
export function parsePublicKeyBlob(blob, { what = 'The key data', allowCertificate = true } = {}) {
    const r = new SshReader(blob, what)
    const type = r.name('the key type')
    const info = KEY_TYPES[type]
    if (!info) fail(unknownTypeMessage(type))
    if (info.cert) {
        if (!allowCertificate) fail(`${what} is a certificate, which can’t sign other certificates.`)
        r.string('the certificate nonce')
    }
    const fieldsStart = r.pos
    const fields = readKeyFields(r, info)
    const plainBlob = info.cert ? concatBytes(encodeSshString(info.plain), blob.subarray(fieldsStart, r.pos)) : blob
    const certificate = info.cert ? readCertificate(r, blob) : null
    r.end(what)
    const bits = keyBits(info, fields)
    const key = { type, info, label: info.label, kind: info.kind, bits, fields, blob, plainBlob, certificate, warnings: [] }
    if (info.family === 'dsa') key.warnings.push({ tone: 'warning', text: 'DSA keys are obsolete: OpenSSH disabled them by default in 7.0 and removed them in 10.0. Replace this key with an Ed25519 one.' })
    if (info.family === 'rsa' && bits < 1024) key.warnings.push({ tone: 'danger', text: `OpenSSH refuses RSA keys shorter than 1024 bits, and this one has ${bits}.` })
    else if (info.family === 'rsa' && bits < 2048) key.warnings.push({ tone: 'warning', text: `A ${bits}-bit RSA key is weak by today’s standards. Use at least 3072 bits, or Ed25519.` })
    if (certificate) {
        const { critical, signatureType } = certificate
        for (const option of [...critical, ...certificate.extensions]) {
            if (option.problem) key.warnings.push({ tone: 'warning', text: option.problem })
        }
        const unknownCritical = critical.filter(o => !o.known)
        if (unknownCritical.length) key.warnings.push({ tone: 'danger', text: `OpenSSH refuses certificates with critical options it doesn’t know: ${unknownCritical.map(o => o.name).join(', ')}.` })
        if (signatureType === 'ssh-rsa') key.warnings.push({ tone: 'warning', text: 'The CA signed this certificate with ssh-rsa (SHA-1), which OpenSSH 8.2 and later refuse by default. Sign it again with rsa-sha2-512.' })
        if (certificate.type === 'host' && critical.length) key.warnings.push({ tone: 'warning', text: 'Host certificates shouldn’t have critical options; OpenSSH refuses them.' })
    }
    return key
}

/** The OpenSSH name of a curve given as a JWK/WebCrypto name ("P-256" → "nistp256"), or null. */
export const curveIdFromName = (name) => CURVE_BY_NAME[name] ?? null

/** Builds a plain public key blob from its fields. */
export function buildPublicKeyBlob(type, fields) {
    const info = KEY_TYPES[type]
    if (!info || info.cert) fail(`Can’t build a ${type} key.`)
    const w = new SshWriter().string(type)
    switch (info.family) {
        case 'rsa':
            w.mpint(fields.e).mpint(fields.n)
            break
        case 'dsa':
            w.mpint(fields.p).mpint(fields.q).mpint(fields.g).mpint(fields.y)
            break
        case 'ecdsa':
            w.string(info.curve).string(fields.point)
            break
        default:
            w.string(fields.pk)
    }
    if (info.sk) w.string(fields.application)
    return w.bytes()
}

// ---------------------------------------------------------------------------
// Fingerprints and randomart (ssh-keygen -l / -lv)
// ---------------------------------------------------------------------------

const AUGMENTATION = ' .o+=*BOX@%&#/^SE'
const FIELD_W = 17 // FLDSIZE_X
const FIELD_H = 9 // FLDSIZE_Y

/** The title in the randomart's top border, as sshkey.c builds it in a 17-byte buffer. */
export function randomartTitle(label, bits) {
    let title = `[${label} ${bits}]`
    if (title.length > FIELD_W) title = `[${label}]`
    return title.slice(0, FIELD_W - 1)
}

/** The "drunken bishop" picture of a digest, exactly as `ssh-keygen -lv` draws it. */
export function randomart(digest, title, hashName = 'SHA256') {
    const max = AUGMENTATION.length - 1
    const field = Array.from({ length: FIELD_W }, () => new Uint8Array(FIELD_H))
    let x = FIELD_W >> 1
    let y = FIELD_H >> 1
    for (const byte of digest) {
        let input = byte
        for (let step = 0; step < 4; step++) {
            x = Math.min(Math.max(x + (input & 1 ? 1 : -1), 0), FIELD_W - 1)
            y = Math.min(Math.max(y + (input & 2 ? 1 : -1), 0), FIELD_H - 1)
            if (field[x][y] < max - 2) field[x][y]++
            input >>= 2
        }
    }
    field[FIELD_W >> 1][FIELD_H >> 1] = max - 1
    field[x][y] = max
    const border = (label) => {
        const left = Math.floor((FIELD_W - label.length) / 2)
        return `+${'-'.repeat(left)}${label}${'-'.repeat(FIELD_W - left - label.length)}+`
    }
    const rows = []
    for (let row = 0; row < FIELD_H; row++) {
        let line = '|'
        for (let col = 0; col < FIELD_W; col++) line += AUGMENTATION[Math.min(field[col][row], max)]
        rows.push(`${line}|`)
    }
    return [border(title), ...rows, border(`[${hashName}]`)].join('\n')
}

/** "SHA256:…" as ssh-keygen prints it (Base64 without padding). */
export const sha256Fingerprint = (blob) => `SHA256:${base64NoPad(sha256(blob))}`

/** "MD5:aa:bb:…" as `ssh-keygen -E md5` prints it. */
export const md5Fingerprint = (blob) => `MD5:${bytesToHex(md5(blob)).match(/../g).join(':')}`

/**
 * Everything ssh-keygen prints for a key: { line, sha256, md5, randomart }.
 * `comment` is what ssh-keygen would print as the comment (null: "no comment").
 */
export function keyFingerprints(key, comment = null) {
    const digest = sha256(key.plainBlob)
    const fingerprint = `SHA256:${base64NoPad(digest)}`
    return {
        sha256: fingerprint,
        md5: md5Fingerprint(key.plainBlob),
        line: `${key.bits} ${fingerprint} ${comment ?? 'no comment'} (${key.label})`,
        randomart: randomart(digest, randomartTitle(key.label, key.bits), 'SHA256'),
    }
}

// ---------------------------------------------------------------------------
// Public key lines
// ---------------------------------------------------------------------------

/** "type base64 comment", the format of id_*.pub files and authorized_keys. */
export function formatPublicKeyLine(key, comment = '') {
    const clean = String(comment ?? '').replace(/[\r\n]+/g, ' ').trim()
    return `${key.type} ${bytesToBase64(key.blob)}${clean ? ` ${clean}` : ''}`
}

const wrap = (text, width) => text.match(new RegExp(`.{1,${width}}`, 'g')) ?? []

/**
 * RFC 4716 ("---- BEGIN SSH2 PUBLIC KEY ----"), as `ssh-keygen -e` writes it.
 * Header lines longer than 72 characters are continued with a backslash.
 */
export function formatRfc4716(key, comment = '') {
    const clean = String(comment ?? '').replace(/[\r\n"\\]+/g, ' ').trim()
    const lines = ['---- BEGIN SSH2 PUBLIC KEY ----']
    if (clean) {
        const header = `Comment: "${clean}"`
        const chunks = wrap(header, 71)
        chunks.forEach((chunk, i) => lines.push(i < chunks.length - 1 ? `${chunk}\\` : chunk))
    }
    lines.push(...wrap(bytesToBase64(key.blob), 70), '---- END SSH2 PUBLIC KEY ----')
    return `${lines.join('\n')}\n`
}

function parseKeyText(text, what) {
    const m = /^(\S+)(?:[ \t]+(\S+))?(?:[ \t]+(.*))?$/.exec(text)
    const typeName = m[1]
    if (!KEY_TYPES[typeName]) fail(unknownTypeMessage(typeName))
    if (!m[2]) fail(`The ${typeName} key has no key data after its type.`)
    const blob = decodeKeyBase64(m[2], what)
    const key = parsePublicKeyBlob(blob, { what })
    if (key.type !== typeName) fail(`The line says ${typeName}, but the key data is a ${key.type} key.`)
    return { key, comment: (m[3] ?? '').trim() }
}

// ---------------------------------------------------------------------------
// authorized_keys options (auth-options.c)
// ---------------------------------------------------------------------------

const FLAG_OPTIONS = {
    restrict: { negatable: false, on: 'Restricted: no port, agent or X11 forwarding, no terminal and no ~/.ssh/rc, unless allowed again below' },
    'cert-authority': { negatable: false, on: 'Trusts certificates signed by this key (a CA), not the key itself' },
    'port-forwarding': { negatable: true, on: 'Port forwarding allowed', off: 'No port forwarding' },
    'agent-forwarding': { negatable: true, on: 'Agent forwarding allowed', off: 'No agent forwarding' },
    'x11-forwarding': { negatable: true, on: 'X11 forwarding allowed', off: 'No X11 forwarding' },
    pty: { negatable: true, on: 'Terminal (PTY) allowed', off: 'No terminal (PTY)' },
    'user-rc': { negatable: true, on: '~/.ssh/rc runs', off: '~/.ssh/rc doesn’t run' },
    'touch-required': { negatable: true, on: 'The security key must be touched', off: 'The security key doesn’t need a touch' },
    'verify-required': { negatable: true, on: 'The security key must verify the user (PIN or biometrics)', off: 'No user verification required' },
}
const VALUE_OPTIONS = {
    command: 'Forced command: runs instead of whatever the client asks for',
    principals: 'Certificate principals accepted (with cert-authority)',
    from: 'Only from these hosts or addresses',
    'expiry-time': 'The key stops working at',
    environment: 'Sets an environment variable (sshd needs PermitUserEnvironment)',
    permitopen: 'Allowed local forwarding (-L) target',
    permitlisten: 'Allowed remote forwarding (-R) listen address',
    tunnel: 'Forces this tun device',
}

/** Index just past the options field: the first unquoted space or tab (sshkey_advance_past_options). */
function endOfLeadingField(text) {
    let quoted = false
    let i = 0
    for (; i < text.length && (quoted || (text[i] !== ' ' && text[i] !== '\t')); i++) {
        if (text[i] === '\\' && text[i + 1] === '"') i++
        else if (text[i] === '"') quoted = !quoted
    }
    return { end: i, unterminated: quoted }
}

/** YYYYMMDD[HHMM[SS]] with an optional Z or UTC suffix (local time otherwise), as in authorized_keys expiry-time. */
export function parseExpiryTime(text) {
    let s = String(text)
    let utc = false
    if (s.length > 1 && /z$/i.test(s)) {
        utc = true
        s = s.slice(0, -1)
    } else if (s.length > 3 && /utc$/i.test(s)) {
        utc = true
        s = s.slice(0, -3)
    }
    if (![8, 12, 14].includes(s.length) || !/^\d+$/.test(s)) fail(`“${text}” isn’t a valid time: use YYYYMMDD, YYYYMMDDHHMM or YYYYMMDDHHMMSS, with Z at the end for UTC.`)
    const n = (from, to) => Number(s.slice(from, to))
    const [year, month, day] = [n(0, 4), n(4, 6), n(6, 8)]
    const [hour, minute, second] = s.length >= 12 ? [n(8, 10), n(10, 12), s.length === 14 ? n(12, 14) : 0] : [0, 0, 0]
    const date = new Date(0)
    if (utc) {
        date.setUTCFullYear(year, month - 1, day)
        date.setUTCHours(hour, minute, second, 0)
    } else {
        date.setFullYear(year, month - 1, day)
        date.setHours(hour, minute, second, 0)
    }
    const check = utc
        ? [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes()]
        : [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()]
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || check[0] !== year || check[1] !== month || check[2] !== day) {
        fail(`“${text}” isn’t a real date and time.`)
    }
    const pad = (n) => String(n).padStart(2, '0')
    // As written: sshd reads a time without Z in the server's own time zone
    const display = `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}${utc ? ' UTC' : ''}`
    return { text, utc, ms: date.getTime(), display }
}

function dequote(text, pos, name) {
    if (text[pos] !== '"') return { error: `${name}= needs a value in double quotes, e.g. ${name}="…".` }
    let value = ''
    let i = pos + 1
    for (; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && text[i + 1] === '"') i++
        value += text[i]
    }
    if (i >= text.length) return { error: `The value of ${name} has no closing quote.` }
    return { value, end: i + 1 }
}

/**
 * Parses the options before a key in authorized_keys, as sshd does.
 * @returns {{ options: { name, negated, value, description, raw }[], error: string | null }}
 *   error: why sshd would refuse the whole line (unknown option, bad quoting…).
 */
export function parseAuthorizedOptions(field) {
    const options = []
    let pos = 0
    const stop = (error) => ({ options, error })
    while (pos < field.length) {
        const rest = field.slice(pos)
        const nameMatch = /^[A-Za-z0-9-]+/.exec(rest)
        const word = nameMatch ? nameMatch[0] : ''
        const lower = word.toLowerCase()
        let option
        if (rest[word.length] === '=') {
            const name = lower
            if (!VALUE_OPTIONS[name]) return stop(`“${word}” isn’t an option sshd knows, so sshd ignores this whole line.`)
            const quoted = dequote(field, pos + word.length + 1, name)
            if (quoted.error) return stop(quoted.error)
            option = { name, negated: false, value: quoted.value, description: VALUE_OPTIONS[name], raw: field.slice(pos, quoted.end) }
            pos = quoted.end
            if (name === 'expiry-time') {
                try {
                    option.expiry = parseExpiryTime(option.value)
                } catch (error) {
                    return stop(`expiry-time: ${error.message}`)
                }
            } else if (name === 'environment' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(option.value)) {
                return stop(`environment="${option.value}" must look like NAME=value.`)
            } else if (name === 'tunnel' && !/^\d+$/.test(option.value)) {
                return stop(`tunnel="${option.value}" must be a number.`)
            } else if ((name === 'command' || name === 'principals') && options.some(o => o.name === name)) {
                return stop(`There’s more than one ${name}= option, which sshd refuses.`)
            }
        } else {
            const negated = lower.startsWith('no-') && FLAG_OPTIONS[lower.slice(3)]?.negatable
            const name = negated ? lower.slice(3) : lower
            const flag = FLAG_OPTIONS[name]
            if (!word || !flag || (lower.startsWith('no-') && !negated)) {
                const shown = word || rest.split(',')[0]
                return stop(`“${shown}” isn’t an option sshd knows, so sshd ignores this whole line.`)
            }
            option = { name, negated, value: null, description: negated ? flag.off : flag.on, raw: field.slice(pos, pos + word.length) }
            pos += word.length
        }
        options.push(option)
        if (pos >= field.length) break
        if (field[pos] !== ',') return stop(`Unexpected “${field[pos]}” after ${option.raw}: options are separated by commas, without spaces.`)
        pos++
        if (pos >= field.length) return stop('The options end with a comma.')
    }
    return { options, error: null }
}

// ---------------------------------------------------------------------------
// known_hosts (hostfile.c, match.c)
// ---------------------------------------------------------------------------

const HASH_MAGIC = '|1|'

function parseHostField(field) {
    if (field.startsWith('|')) {
        if (!field.startsWith(HASH_MAGIC)) fail(`“${field.slice(0, 12)}…” isn’t a hashed host name: those start with |1|.`)
        const parts = field.slice(HASH_MAGIC.length).split('|')
        if (parts.length !== 2) fail('A hashed host name looks like |1|salt|hash.')
        let salt
        let hash
        try {
            salt = decodeKeyBase64(parts[0], 'The salt')
            hash = decodeKeyBase64(parts[1], 'The hash')
        } catch (error) {
            fail(`The hashed host name is damaged: ${error.message}`)
        }
        if (salt.length !== 20 || hash.length !== 20) fail('The hashed host name is damaged: its salt and hash must be 20 bytes each.')
        return { hashed: true, text: field, salt, hash }
    }
    const patterns = field.split(',').map(p => (p.startsWith('!') ? { pattern: p.slice(1), negated: true } : { pattern: p, negated: false }))
    if (patterns.some(p => !p.pattern)) fail(`“${field}” has an empty host name.`)
    return { hashed: false, text: field, patterns }
}

/** Glob match with * and ? (match_pattern), iterative so long inputs can’t blow up. */
export function matchPattern(text, pattern) {
    let t = 0
    let p = 0
    let star = -1
    let mark = 0
    while (t < text.length) {
        if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
            t++
            p++
        } else if (p < pattern.length && pattern[p] === '*') {
            star = p++
            mark = t
        } else if (star !== -1) {
            p = star + 1
            t = ++mark
        } else {
            return false
        }
    }
    while (p < pattern.length && pattern[p] === '*') p++
    return p === pattern.length
}

/**
 * Matches a host name against a comma-separated pattern list (match_hostname):
 * 1 for a match, -1 when a negated pattern (!host) matches, 0 otherwise.
 * Both sides are compared in lower case.
 */
export function matchHostList(host, list) {
    const name = host.toLowerCase()
    let positive = false
    for (const raw of list.split(',')) {
        const negated = raw.startsWith('!')
        const pattern = (negated ? raw.slice(1) : raw).toLowerCase()
        if (matchPattern(name, pattern)) {
            if (negated) return -1
            positive = true
        }
    }
    return positive ? 1 : 0
}

/** What ssh looks up in known_hosts: the host in lower case, as "[host]:port" when the port isn’t 22. */
export function knownHostsName(host, port = 22) {
    const name = String(host ?? '').trim().toLowerCase()
    if (!name) return ''
    if (/^\[[^\]]+\]:\d+$/.test(name)) return name
    const p = Number(port)
    return !Number.isInteger(p) || p === 22 || p <= 0 ? name : `[${name}]:${p}`
}

async function hmacSha1(key, message) {
    const subtle = globalThis.crypto?.subtle
    if (subtle) {
        const cryptoKey = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
        return new Uint8Array(await subtle.sign('HMAC', cryptoKey, message))
    }
    return hmac('SHA-1', key, message) // plain-http origins have no WebCrypto
}

/** "|1|salt|hash" for a host name and salt, as `ssh-keygen -H` writes it (HMAC-SHA1). */
export async function hashHostName(salt, name) {
    const digest = await hmacSha1(salt, utf8Encoder.encode(name))
    return `${HASH_MAGIC}${bytesToBase64(salt)}|${bytesToBase64(digest)}`
}

/**
 * Which known_hosts entries match a host, as `ssh-keygen -F` finds them.
 * @param {object[]} items  inspectSsh() items (only kind 'known' entries are checked)
 * @returns {Promise<{ name, matches: Map<number, 'match' | 'negated'> }>} keyed by item index
 */
export async function findKnownHostMatches(items, host, port = 22) {
    const name = knownHostsName(host, port)
    const matches = new Map()
    if (!name) return { name, matches }
    await Promise.all(items.map(async (item) => {
        if (item.kind !== 'known') return
        if (item.hosts.hashed) {
            if (await hashHostName(item.hosts.salt, name) === item.hosts.text) matches.set(item.index, 'match')
        } else {
            const result = matchHostList(name, item.hosts.text)
            if (result === 1) matches.set(item.index, 'match')
            else if (result === -1) matches.set(item.index, 'negated')
        }
    }))
    return { name, matches }
}

// ---------------------------------------------------------------------------
// Lines: public keys, authorized_keys and known_hosts entries
// ---------------------------------------------------------------------------

const ALL_FLAG_WORDS = new Set(Object.entries(FLAG_OPTIONS).flatMap(([name, f]) => (f.negatable ? [name, `no-${name}`] : [name])))

// Options or host names? Host patterns never hold quotes or "=", and options are a known vocabulary.
function looksLikeOptions(field, hint) {
    if (hint === 'authorized_keys') return true
    if (hint === 'known_hosts') return false
    if (/["=]/.test(field)) return true
    return field.split(',').every(part => ALL_FLAG_WORDS.has(part.toLowerCase()) || /^no-/i.test(part))
}

/** "authorized_keys" or "known_hosts" when a file name says what the file is. */
export function fileHint(fileName) {
    const name = String(fileName ?? '').toLowerCase().split(/[\\/]/).pop()
    if (/authorized_keys/.test(name)) return 'authorized_keys'
    if (/known_hosts/.test(name)) return 'known_hosts'
    return null
}

// What a line’s leading field clearly is, or null when it could be either
// (a lone word like "myserver" or "unknown-option")
function leadingFieldVote(line) {
    const first = line.split(/[ \t]/)[0]
    if (!first || KEY_TYPES[first] || first.startsWith('#')) return null
    if (first === '@cert-authority' || first === '@revoked') return 'known_hosts'
    const { end } = endOfLeadingField(line)
    const field = line.slice(0, end)
    if (!KEY_TYPES[line.slice(end).trim().split(/[ \t]/)[0]]) return null // not a key line (PEM body, junk…)
    if (field.startsWith(HASH_MAGIC)) return 'known_hosts'
    if (/["=]/.test(field) || field.split(',').every(part => ALL_FLAG_WORDS.has(part.toLowerCase()))) return 'authorized_keys'
    if (/[.:[\]*?]/.test(field)) return 'known_hosts'
    return null
}

/** The kind of file a text is, from the lines that can only be one or the other. */
export function contentHint(lines) {
    let authorized = 0
    let known = 0
    for (const raw of lines) {
        const vote = leadingFieldVote(raw.trim())
        if (vote === 'authorized_keys') authorized++
        else if (vote === 'known_hosts') known++
    }
    if (authorized && !known) return 'authorized_keys'
    if (known && !authorized) return 'known_hosts'
    return null
}

/**
 * One line of a .pub, authorized_keys or known_hosts file (already trimmed).
 * Returns an item, or throws SshFormatError.
 */
export function parseKeyLine(text, hint = null) {
    const firstEnd = text.search(/[ \t]/)
    const first = firstEnd === -1 ? text : text.slice(0, firstEnd)
    if (KEY_TYPES[first]) {
        const { key, comment } = parseKeyText(text, 'The key data')
        // ssh-keygen -l ignores a trailing comment that starts with #
        return { kind: hint === 'authorized_keys' ? 'authorized' : 'key', key, comment, keygenComment: comment && !comment.startsWith('#') ? comment : null, options: [], optionsError: null }
    }
    if (OTHER_TYPES[first]) fail(OTHER_TYPES[first])
    if (/^\d+$/.test(first) && /^\d+[ \t]+\d+[ \t]+\d+/.test(text)) {
        fail('This is an SSH-1 RSA key (bits, exponent, modulus). SSH-1 was removed from OpenSSH in 7.6; generate a new key.')
    }

    let marker = null
    let body = text
    if (first.startsWith('@')) {
        if (first !== '@cert-authority' && first !== '@revoked') fail(`Unknown marker “${first}”: known_hosts only has @cert-authority and @revoked.`)
        marker = first.slice(1)
        body = text.slice(firstEnd === -1 ? text.length : firstEnd).replace(/^[ \t]+/, '')
        if (!body) fail(`The ${first} line has no host names or key.`)
    }
    const { end, unterminated } = endOfLeadingField(body)
    if (unterminated) fail('A quoted option value has no closing quote, so sshd ignores this line.')
    const field = body.slice(0, end)
    const rest = body.slice(end).replace(/^[ \t]+/, '')
    const keyType = rest.split(/[ \t]/)[0]
    if (/^AAAA[A-Za-z0-9+/]{16,}={0,2}$/.test(field)) fail('This is Base64 key data without its key type in front, e.g. “ssh-ed25519 AAAA…”.')
    if (!rest) fail(`“${field.length > 40 ? `${field.slice(0, 40)}…` : field}” isn’t a key: a key line starts with its type, e.g. ssh-ed25519.`)
    if (!KEY_TYPES[keyType]) {
        if (OTHER_TYPES[keyType]) fail(OTHER_TYPES[keyType])
        fail(`“${first.length > 40 ? `${first.slice(0, 40)}…` : first}” isn’t a key type OpenSSH knows, and no key follows it.`)
    }
    const { key, comment } = parseKeyText(rest, 'The key data')
    const keygenComment = comment && !comment.startsWith('#') ? comment : field

    if (marker || field.startsWith('|') || !looksLikeOptions(field, hint)) {
        const hosts = parseHostField(field)
        if (marker === 'cert-authority' && hosts.hashed) key.warnings.push({ tone: 'warning', text: '@cert-authority lines usually name host patterns; hashed names only match one exact host.' })
        return { kind: 'known', key, comment, keygenComment, marker, hosts }
    }
    const { options, error } = parseAuthorizedOptions(field)
    if (options.some(o => o.name === 'cert-authority') && key.certificate) key.warnings.push({ tone: 'warning', text: 'cert-authority needs a CA key, not a certificate.' })
    return { kind: 'authorized', key, comment, keygenComment, options, optionsError: error, optionsText: field }
}

// ---------------------------------------------------------------------------
// Certificates: validity and signature
// ---------------------------------------------------------------------------

export const CERT_FOREVER = 0xffffffffffffffffn
const DAY_MS = 86_400_000
const MAX_DATE_SECONDS = 253402300799n // 9999-12-31T23:59:59Z

/** Seconds since the epoch as "2025-01-01T00:00:00" (ssh-keygen’s format), local or UTC; null when out of range. */
export function formatSshTime(seconds, { utc = false } = {}) {
    if (seconds > MAX_DATE_SECONDS) return null
    const d = new Date(Number(seconds) * 1000)
    const pad = (n, w = 2) => String(n).padStart(w, '0')
    const parts = utc
        ? [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
        : [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]
    return `${pad(parts[0], 4)}-${pad(parts[1])}-${pad(parts[2])}T${pad(parts[3])}:${pad(parts[4])}:${pad(parts[5])}`
}

/** The "Valid:" line of `ssh-keygen -L` ("from … to …", "forever", "after …", "before …"). */
export function formatCertValidity(cert, { utc = false } = {}) {
    const { validAfter, validBefore } = cert
    if (validAfter === 0n && validBefore === CERT_FOREVER) return 'forever'
    const time = (s) => formatSshTime(s, { utc }) ?? `${s} (beyond year 9999)`
    if (validAfter === 0n) return `before ${time(validBefore)}`
    if (validBefore === CERT_FOREVER) return `after ${time(validAfter)}`
    return `from ${time(validAfter)} to ${time(validBefore)}`
}

const days = (n) => plural(n, 'day')

/**
 * A certificate’s validity at `now` (ms): { state, tone, text }. valid_before is
 * exclusive, as in OpenSSH; days are whole calendar days in local time.
 */
export function certificateStatus(cert, now, { startOfDay = startOfLocalDay } = {}) {
    const { validAfter, validBefore } = cert
    const between = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / DAY_MS)
    const toMs = (s) => (s > MAX_DATE_SECONDS ? Infinity : Number(s) * 1000)
    if (validAfter === 0n && validBefore === CERT_FOREVER) return { state: 'valid', tone: 'success', text: 'Valid forever' }
    const nowSeconds = BigInt(Math.floor(now / 1000))
    if (nowSeconds < validAfter) {
        const start = toMs(validAfter)
        if (start === Infinity) return { state: 'not-yet-valid', tone: 'warning', text: 'Not yet valid' }
        const d = between(now, start)
        return { state: 'not-yet-valid', tone: 'warning', text: d === 0 ? 'Not yet valid · starts today' : `Not yet valid · starts in ${days(d)}` }
    }
    if (nowSeconds >= validBefore) {
        const d = between(toMs(validBefore), now)
        return { state: 'expired', tone: 'danger', text: d === 0 ? 'Expired today' : `Expired ${days(d)} ago` }
    }
    if (validBefore === CERT_FOREVER || toMs(validBefore) === Infinity) return { state: 'valid', tone: 'success', text: 'Valid · no expiry' }
    const d = between(now, toMs(validBefore))
    return { state: 'valid', tone: d <= 30 ? 'warning' : 'success', text: d === 0 ? 'Valid · expires today' : `Valid · expires in ${days(d)}` }
}

const SIGNATURE_HASHES = { 'rsa-sha2-256': 'SHA-256', 'rsa-sha2-512': 'SHA-512', 'ssh-rsa': 'SHA-1' }

function mpintsToRaw(blob, size) {
    const r = new SshReader(blob, 'The ECDSA signature')
    const rValue = r.mpint('r')
    const sValue = r.mpint('s')
    r.end()
    if (rValue.length > size || sValue.length > size) fail('The ECDSA signature is too long for the curve.')
    const out = new Uint8Array(size * 2)
    out.set(rValue, size - rValue.length)
    out.set(sValue, 2 * size - sValue.length)
    return out
}

/**
 * Checks a certificate’s signature with its CA key (WebCrypto).
 * @returns {Promise<{ status: 'valid' | 'invalid' | 'unsupported', reason?: string }>}
 */
export async function verifyCertificateSignature(cert) {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return { status: 'unsupported', reason: 'WebCrypto isn’t available on this page (it needs HTTPS or localhost).' }
    const { caKey, signature, signedData } = cert
    const { family, sk } = caKey.info
    if (sk) return { status: 'unsupported', reason: 'Signatures made by security-key CAs can’t be checked here.' }
    try {
        switch (family) {
            case 'ed25519': {
                if (signature.type !== 'ssh-ed25519') return { status: 'invalid', reason: `The signature type ${signature.type} doesn’t match the CA’s Ed25519 key.` }
                const key = await subtle.importKey('raw', caKey.fields.pk, { name: 'Ed25519' }, false, ['verify'])
                return result(await subtle.verify({ name: 'Ed25519' }, key, signature.blob, signedData))
            }
            case 'ecdsa': {
                const curve = CURVES[caKey.info.curve]
                if (signature.type !== caKey.type) return { status: 'invalid', reason: `The signature type ${signature.type} doesn’t match the CA’s ${caKey.type} key.` }
                const key = await subtle.importKey('raw', caKey.fields.point, { name: 'ECDSA', namedCurve: curve.name }, false, ['verify'])
                return result(await subtle.verify({ name: 'ECDSA', hash: curve.hash }, key, mpintsToRaw(signature.blob, curve.size), signedData))
            }
            case 'rsa': {
                const hash = SIGNATURE_HASHES[signature.type]
                if (!hash) return { status: 'invalid', reason: `The signature type ${signature.type} doesn’t match the CA’s RSA key.` }
                const size = Math.ceil(bitLength(caKey.fields.n) / 8)
                if (signature.blob.length > size) return { status: 'invalid', reason: 'The RSA signature is longer than the CA’s key.' }
                const padded = new Uint8Array(size)
                padded.set(signature.blob, size - signature.blob.length)
                const jwk = { kty: 'RSA', n: bytesToBase64Url(caKey.fields.n), e: bytesToBase64Url(caKey.fields.e), ext: true }
                const key = await subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify'])
                return result(await subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, padded, signedData))
            }
            default:
                return { status: 'unsupported', reason: `${caKey.kind} signatures can’t be checked in the browser.` }
        }
    } catch (error) {
        if (error instanceof SshFormatError) return { status: 'invalid', reason: error.message }
        return { status: 'unsupported', reason: `The browser couldn’t check it (${error?.message || error?.name || 'not supported'}).` }
    }
}

function result(ok) {
    return ok ? { status: 'valid' } : { status: 'invalid', reason: 'The signature doesn’t match: OpenSSH will refuse this certificate.' }
}

// ---------------------------------------------------------------------------
// PEM and JWK public keys
// ---------------------------------------------------------------------------

function derLength(length) {
    if (length < 0x80) return Uint8Array.of(length)
    const out = []
    for (let n = length; n > 0; n = Math.floor(n / 256)) out.unshift(n & 0xff)
    return Uint8Array.of(0x80 | out.length, ...out)
}
const der = (tag, ...parts) => {
    const content = concatBytes(...parts)
    return concatBytes(Uint8Array.of(tag), derLength(content.length), content)
}
const derInteger = (magnitude) => {
    let i = 0
    while (i < magnitude.length - 1 && magnitude[i] === 0) i++
    const m = magnitude.length ? magnitude.subarray(i) : Uint8Array.of(0)
    return der(0x02, m[0] & 0x80 ? concatBytes(Uint8Array.of(0), m) : m)
}
const derOid = (bytes) => der(0x06, bytes)
const derBitString = (bytes) => der(0x03, Uint8Array.of(0), bytes)
const OID_EC_PUBLIC_KEY = Uint8Array.of(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01)
const OID_ED25519 = Uint8Array.of(0x2b, 0x65, 0x70)
const OID_DSA = Uint8Array.of(0x2a, 0x86, 0x48, 0xce, 0x38, 0x04, 0x01)

/** Why a key has no PEM/JWK form, or null when it has one. */
export function conversionProblem(key) {
    if (key.info.sk) return 'Security key (FIDO) keys only exist in OpenSSH form: PEM and JWK have no place for their application string.'
    return null
}

/** RSAPublicKey (PKCS#1) DER of an RSA key. */
export function keyToPkcs1(key) {
    if (key.info.family !== 'rsa') fail('Only RSA keys have a PKCS#1 form.')
    return der(0x30, derInteger(key.fields.n), derInteger(key.fields.e))
}

/** SubjectPublicKeyInfo DER ("BEGIN PUBLIC KEY"), like `ssh-keygen -e -m PKCS8`. Certificates give their key. */
export function keyToSpki(key) {
    const problem = conversionProblem(key)
    if (problem) fail(problem)
    const { fields } = key
    switch (key.info.family) {
        case 'rsa':
            return pkcs1ToSpki(keyToPkcs1(key))
        case 'ecdsa':
            return der(0x30, der(0x30, derOid(OID_EC_PUBLIC_KEY), derOid(CURVES[key.info.curve].oid)), derBitString(fields.point))
        case 'ed25519':
            return der(0x30, der(0x30, derOid(OID_ED25519)), derBitString(fields.pk))
        case 'dsa':
            return der(0x30, der(0x30, derOid(OID_DSA), der(0x30, derInteger(fields.p), derInteger(fields.q), derInteger(fields.g))), derBitString(derInteger(fields.y)))
        default:
            return fail(`${key.kind} keys can’t be converted.`)
    }
}

/** Public JWK: { jwk } or { jwk: null, reason }. */
export function keyToJwk(key) {
    const problem = conversionProblem(key)
    if (problem) return { jwk: null, reason: problem }
    const b64 = bytesToBase64Url
    const { fields } = key
    switch (key.info.family) {
        case 'rsa':
            return { jwk: { kty: 'RSA', n: b64(fields.n), e: b64(fields.e) } }
        case 'ecdsa': {
            const curve = CURVES[key.info.curve]
            return { jwk: { kty: 'EC', crv: curve.jwk, x: b64(fields.point.subarray(1, 1 + curve.size)), y: b64(fields.point.subarray(1 + curve.size)) } }
        }
        case 'ed25519':
            return { jwk: { kty: 'OKP', crv: 'Ed25519', x: b64(fields.pk) } }
        default:
            return { jwk: null, reason: 'JWK has no DSA key type.' }
    }
}

const NO_SSH_FORM = {
    'RSA-PSS': 'RSA-PSS keys are restricted to PSS signatures, which SSH doesn’t use.',
    Ed448: 'OpenSSH doesn’t support Ed448 keys.',
    X25519: 'X25519 keys are for key agreement, not SSH authentication.',
    X448: 'X448 keys are for key agreement, not SSH authentication.',
    DH: 'Diffie-Hellman keys can’t be used for SSH authentication.',
}

/** A SubjectPublicKeyInfo (DER) as a parsed SSH key. */
export function keyFromSpki(spki) {
    const info = parsePublicKeyInfo(spki)
    switch (info.type) {
        case 'RSA':
            return parsePublicKeyBlob(buildPublicKeyBlob('ssh-rsa', { e: info.rsa.eBytes, n: info.rsa.n }), { what: 'The PEM key' })
        case 'EC': {
            const curveId = curveIdFromName(info.curve?.name)
            if (!curveId) fail(`SSH only uses the P-256, P-384 and P-521 curves, not ${info.curve?.name ?? 'this one'}.`)
            if (info.ec.compressed) fail('This EC key uses a compressed point, which SSH can’t use. Export it uncompressed (openssl ec -pubin -conv_form uncompressed).')
            return parsePublicKeyBlob(buildPublicKeyBlob(`ecdsa-sha2-${curveId}`, { point: info.ec.point }), { what: 'The PEM key' })
        }
        case 'Ed25519':
            return parsePublicKeyBlob(buildPublicKeyBlob('ssh-ed25519', { pk: info.okp.x }), { what: 'The PEM key' })
        case 'DSA':
            return fail('DSA keys are obsolete and aren’t converted here.')
        default:
            return fail(NO_SSH_FORM[info.type] ?? `SSH has no key type for ${info.summary}.`)
    }
}

function jwkBytes(jwk, member, size) {
    const value = jwk[member]
    if (typeof value !== 'string' || !value) fail(`The JWK has no “${member}”.`)
    let bytes
    try {
        bytes = base64UrlToBytes(value)
    } catch (error) {
        fail(`The JWK’s “${member}” isn’t Base64url: ${error.message}.`)
    }
    if (size && bytes.length !== size) fail(`The JWK’s “${member}” should be ${size} bytes, not ${bytes.length}.`)
    return bytes
}

const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']

/** True when a JWK holds private (or symmetric) key material. */
export const isPrivateJwk = (jwk) => PRIVATE_JWK_MEMBERS.some(m => jwk?.[m] !== undefined)

/** A JWK (public, or the public part of a private one) as a parsed SSH key. */
export function keyFromJwk(jwk) {
    if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) fail('A JWK is a JSON object with a “kty” member.')
    switch (jwk.kty) {
        case 'RSA':
            return parsePublicKeyBlob(buildPublicKeyBlob('ssh-rsa', { n: jwkBytes(jwk, 'n'), e: jwkBytes(jwk, 'e') }), { what: 'The JWK' })
        case 'EC': {
            const curveId = curveIdFromName(jwk.crv)
            if (!curveId) fail(`SSH only uses the P-256, P-384 and P-521 curves, not ${jwk.crv ?? 'a missing one'}.`)
            const size = CURVES[curveId].size
            const point = concatBytes(Uint8Array.of(4), jwkBytes(jwk, 'x', size), jwkBytes(jwk, 'y', size))
            return parsePublicKeyBlob(buildPublicKeyBlob(`ecdsa-sha2-${curveId}`, { point }), { what: 'The JWK' })
        }
        case 'OKP':
            if (jwk.crv !== 'Ed25519') fail(NO_SSH_FORM[jwk.crv] ?? `SSH has no key type for ${jwk.crv ?? 'this'} OKP keys.`)
            return parsePublicKeyBlob(buildPublicKeyBlob('ssh-ed25519', { pk: jwkBytes(jwk, 'x', 32) }), { what: 'The JWK' })
        case 'oct':
            return fail('This JWK is a symmetric (secret) key, not a key pair, so it has no SSH form.')
        default:
            return fail(jwk.kty === undefined ? 'The JSON has no “kty”, so it isn’t a JWK.' : `SSH has no key type for “${jwk.kty}” JWKs.`)
    }
}

// ---------------------------------------------------------------------------
// OpenSSH private keys (openssh-key-v1): described, never exposed
// ---------------------------------------------------------------------------

export const OPENSSH_MAGIC = utf8Encoder.encode('openssh-key-v1\0')

/** Ciphers OpenSSH can protect a key with: block size and AEAD tag length. */
export const CIPHERS = {
    none: { block: 8, tag: 0, label: 'None (not encrypted)' },
    'aes128-ctr': { block: 16, tag: 0, label: 'AES-128-CTR' },
    'aes192-ctr': { block: 16, tag: 0, label: 'AES-192-CTR' },
    'aes256-ctr': { block: 16, tag: 0, label: 'AES-256-CTR' },
    'aes128-cbc': { block: 16, tag: 0, label: 'AES-128-CBC' },
    'aes192-cbc': { block: 16, tag: 0, label: 'AES-192-CBC' },
    'aes256-cbc': { block: 16, tag: 0, label: 'AES-256-CBC' },
    '3des-cbc': { block: 8, tag: 0, label: 'Triple DES (3DES-CBC)' },
    'aes128-gcm@openssh.com': { block: 16, tag: 16, label: 'AES-128-GCM' },
    'aes256-gcm@openssh.com': { block: 16, tag: 16, label: 'AES-256-GCM' },
    'chacha20-poly1305@openssh.com': { block: 8, tag: 16, label: 'ChaCha20-Poly1305' },
}

// Reads the type-specific private fields and returns the public values they repeat
function readPrivateFields(r, info) {
    switch (info.family) {
        case 'rsa': {
            const n = r.mpint('the RSA modulus')
            const e = r.mpint('the RSA exponent')
            for (const field of ['d', 'iqmp', 'p', 'q']) r.mpint(`the RSA value ${field}`)
            return { n, e }
        }
        case 'dsa': {
            const p = r.mpint('p')
            const q = r.mpint('q')
            const g = r.mpint('g')
            const y = r.mpint('y')
            r.mpint('x')
            return { p, q, g, y }
        }
        case 'ecdsa': {
            const curve = r.name('the curve name')
            const point = r.string('the EC point')
            if (!info.sk) r.mpint('the private value')
            if (curve !== info.curve) fail(`The private key’s curve ${curve} doesn’t match its type.`)
            return { point, ...(info.sk ? readSkPrivate(r) : {}) }
        }
        case 'ed25519': {
            const pk = r.string('the Ed25519 public key')
            if (info.sk) return { pk, ...readSkPrivate(r) }
            const secret = r.string('the Ed25519 private key')
            if (secret.length !== 64) fail('The Ed25519 private key has the wrong length.')
            return { pk }
        }
        default:
            return fail('Unsupported key type.')
    }
}

function readSkPrivate(r) {
    const application = r.text('the application')
    r.u8('the flags')
    r.string('the key handle')
    r.string('the reserved field')
    return { application }
}

function samePublicValues(publicFields, privateFields) {
    return Object.entries(privateFields).every(([name, value]) => {
        const other = publicFields[name]
        return typeof value === 'string' ? value === other : other !== undefined && equalBytes(value, other)
    })
}

/**
 * Describes an OpenSSH private key ("BEGIN OPENSSH PRIVATE KEY" body bytes)
 * without returning any secret: cipher, KDF, rounds, the public key and, when
 * the key isn’t encrypted, its comment and an integrity check.
 */
export function describeOpenSshPrivateKey(bytes) {
    if (bytes.length < OPENSSH_MAGIC.length || !equalBytes(bytes.subarray(0, OPENSSH_MAGIC.length), OPENSSH_MAGIC)) {
        fail('This isn’t an OpenSSH private key: the “openssh-key-v1” header is missing.')
    }
    const r = new SshReader(bytes.subarray(OPENSSH_MAGIC.length), 'The private key file')
    const cipher = r.name('the cipher name')
    const kdf = r.name('the key derivation name')
    const kdfOptions = r.string('the key derivation options')
    const count = r.u32('the number of keys')
    if (count !== 1) fail(`The file says it holds ${count} keys; OpenSSH files hold exactly one.`)
    const publicKey = parsePublicKeyBlob(r.string('the public key'), { what: 'The public key in the file' })
    const section = r.string('the private part')
    const cipherInfo = CIPHERS[cipher]
    const out = {
        cipher,
        cipherLabel: cipherInfo?.label ?? cipher,
        kdf,
        rounds: null,
        saltLength: null,
        encrypted: cipher !== 'none',
        publicKey,
        comment: null,
        damage: null,
    }
    if (kdf === 'bcrypt') {
        const k = new SshReader(kdfOptions, 'The bcrypt options')
        out.saltLength = k.string('the salt').length
        out.rounds = k.u32('the number of rounds')
        k.end()
    } else if (kdf === 'none') {
        if (kdfOptions.length) out.damage = 'The file has key derivation options but no key derivation.'
    }
    if (!cipherInfo) {
        out.damage = `Unknown cipher “${cipher}”.`
        return out
    }
    if (r.remaining !== cipherInfo.tag) {
        out.damage = r.remaining < cipherInfo.tag ? 'The file is cut off: the encryption tag is missing.' : `The file has ${plural(r.remaining - cipherInfo.tag, 'unexpected byte')} at the end.`
        return out
    }
    if (section.length < cipherInfo.block || section.length % cipherInfo.block) {
        out.damage = `The private part is ${plural(section.length, 'byte')} long, which isn’t a whole number of ${cipherInfo.block}-byte blocks.`
        return out
    }
    if (out.encrypted) {
        if (kdf !== 'bcrypt') out.damage = `The key is encrypted with ${cipher} but uses the “${kdf}” key derivation; OpenSSH only uses bcrypt.`
        return out
    }
    if (kdf !== 'none') {
        out.damage = `The key isn’t encrypted but names the “${kdf}” key derivation.`
        return out
    }
    try {
        const s = new SshReader(section, 'The private part')
        const check1 = s.u32('the check number')
        const check2 = s.u32('the check number')
        if (check1 !== check2) fail('Its two check numbers differ, so the key is damaged.')
        const type = s.name('the key type')
        if (type !== publicKey.type) fail(`It holds a ${type} key, but the file’s public key is ${publicKey.type}.`)
        const info = KEY_TYPES[type]
        if (info.cert) {
            s.string('the certificate')
            return out // certificate private keys are rare: their fields aren’t walked
        }
        const values = readPrivateFields(s, info)
        if (!samePublicValues(publicKey.fields, values)) fail('Its public values don’t match the file’s public key, so the file is damaged or was altered.')
        out.comment = s.text('the comment')
        let i = 0
        while (s.remaining) {
            if (s.u8() !== (++i & 0xff)) fail('Its padding is wrong.')
        }
    } catch (error) {
        out.damage = `The private part is damaged: ${error.message}`
    }
    return out
}

// ---------------------------------------------------------------------------
// Input: everything in a pasted text or file
// ---------------------------------------------------------------------------

const PEM_BEGIN = /^-----BEGIN ([A-Z0-9 #.]+)-----$/
const RFC4716_BEGIN = /^---- BEGIN SSH2 (PUBLIC|ENCRYPTED PRIVATE) KEY ----$/
const PRIVATE_PEM = new Set(['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'DSA PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'])
const X509_PEM = new Set(['CERTIFICATE', 'X509 CERTIFICATE', 'TRUSTED CERTIFICATE', 'CERTIFICATE REQUEST', 'NEW CERTIFICATE REQUEST', 'X509 CRL', 'PKCS7', 'CMS'])

function pemBody(lines) {
    const body = []
    let headers = false
    for (const line of lines) {
        if (/^[A-Za-z][A-Za-z0-9-]*:/.test(line)) {
            headers = true
            continue
        }
        if (line.trim()) body.push(line.trim())
    }
    return { base64: body.join(''), headers }
}

function decodePemBase64(base64, label) {
    if (!base64) fail(`The ${label} block is empty.`)
    try {
        return decodeKeyBase64(base64, `The ${label} block`)
    } catch (error) {
        fail(`${error.message} Copy the whole block again, from BEGIN to END.`)
    }
}

function inspectPemBlock(label, lines) {
    if (label === 'OPENSSH PRIVATE KEY') {
        const { base64 } = pemBody(lines)
        return { kind: 'privateKey', privateKey: describeOpenSshPrivateKey(decodePemBase64(base64, label)) }
    }
    if (label === 'PUBLIC KEY' || label === 'RSA PUBLIC KEY') {
        const der0 = decodePemBase64(pemBody(lines).base64, label)
        let key
        try {
            key = keyFromSpki(label === 'RSA PUBLIC KEY' ? pkcs1ToSpki(der0) : der0)
        } catch (error) {
            fail(`The ${label} block can’t be read as an SSH key: ${error.message}`)
        }
        return { kind: 'pem', key, format: label === 'PUBLIC KEY' ? 'PEM (SubjectPublicKeyInfo)' : 'PEM (PKCS#1)' }
    }
    if (PRIVATE_PEM.has(label)) {
        const { headers } = pemBody(lines)
        return { kind: 'pemPrivate', label, encrypted: label === 'ENCRYPTED PRIVATE KEY' || headers }
    }
    if (X509_PEM.has(label)) return { kind: 'x509', label }
    if (/PGP/.test(label)) return { kind: 'unsupported', label, message: 'OpenPGP keys aren’t SSH keys. gpg can export an authentication subkey for SSH: gpg --export-ssh-key <key-id>.' }
    return { kind: 'unsupported', label, message: `“${label}” blocks aren’t SSH keys.` }
}

function inspectRfc4716(kindWord, lines) {
    if (kindWord !== 'PUBLIC') return { kind: 'unsupported', label: 'SSH2 ENCRYPTED PRIVATE KEY', message: 'This is a private key in the old ssh.com format. Convert it with ssh-keygen -i -f key > key.openssh, then open that here.' }
    const headers = {}
    const body = []
    let continued = null
    for (const raw of lines) {
        const line = raw.trim()
        if (continued) {
            continued.value += line.endsWith('\\') ? line.slice(0, -1) : line
            if (!line.endsWith('\\')) continued = null
            continue
        }
        const header = /^([\x21-\x39\x3b-\x7e]{1,64}): ?(.*)$/.exec(line)
        if (header) {
            const entry = { value: header[2].endsWith('\\') ? header[2].slice(0, -1) : header[2] }
            headers[header[1].toLowerCase()] = entry
            if (header[2].endsWith('\\')) continued = entry
            continue
        }
        if (line) body.push(line)
    }
    const blob = decodePemBase64(body.join(''), 'SSH2 PUBLIC KEY')
    const key = parsePublicKeyBlob(blob, { what: 'The SSH2 key' })
    const rawComment = headers.comment?.value ?? ''
    const comment = rawComment.replace(/^"(.*)"$/, '$1')
    return { kind: 'rfc4716', key, comment, format: 'RFC 4716 (SSH2 public key)' }
}

function inspectJson(text, add, addError) {
    let json
    try {
        json = JSON.parse(text)
    } catch (error) {
        addError(1, `This looks like JSON but doesn’t parse: ${error.message}`)
        return
    }
    const list = Array.isArray(json) ? json : Array.isArray(json?.keys) ? json.keys : [json]
    if (!list.length) addError(1, 'The JSON has no keys in it.')
    list.forEach((jwk, i) => {
        const where = list.length > 1 ? `Key ${i + 1} of ${list.length}` : 'The JWK'
        try {
            const key = keyFromJwk(jwk)
            add({ kind: 'jwk', key, line: 1, part: list.length > 1 ? i + 1 : null, private: isPrivateJwk(jwk), kid: typeof jwk.kid === 'string' ? jwk.kid : null, comment: typeof jwk.kid === 'string' ? jwk.kid : '' })
        } catch (error) {
            addError(1, `${where}: ${error.message}`)
        }
    })
}

/**
 * Finds everything in a text: public key lines, authorized_keys and
 * known_hosts entries, certificates, OpenSSH private keys, PEM, RFC 4716 and
 * JWK public keys.
 * @returns {{ items: object[], errors: { line, message }[], notices: string[] }}
 *   Items: { index, kind, line, key?, comment?, keygenComment?, … }; kind is
 *   'key' | 'authorized' | 'known' | 'pem' | 'rfc4716' | 'jwk' | 'privateKey'
 *   | 'pemPrivate' | 'x509' | 'unsupported'.
 */
export function inspectSsh(input, { fileName = null } = {}) {
    const items = []
    const errors = []
    const notices = []
    const text = String(input ?? '').replace(/^\uFEFF/, '')
    if (!text.trim()) return { items, errors, notices }
    if (text.length > MAX_INPUT_CHARS) {
        errors.push({ line: null, message: `The text is too long (the limit is ${MAX_INPUT_CHARS / 1024 / 1024} MB).` })
        return { items, errors, notices }
    }
    const lines = text.split(/\r?\n|\r/)
    const hint = fileHint(fileName) ?? contentHint(lines)
    const add = (item) => {
        if (items.length < MAX_ITEMS) items.push({ ...item, index: items.length })
    }
    const addError = (line, message) => {
        if (errors.length < 200) errors.push({ line, message })
    }

    const trimmed = text.trim()
    // A JWK, a JWK set or an array of JWKs (not a known_hosts line like "[host]:2222 ssh-…")
    if (/^\{|^\[\s*[{\]]/.test(trimmed)) {
        inspectJson(trimmed, add, addError)
        return { items, errors, notices }
    }
    if (/^PuTTY-User-Key-File-\d+:/.test(trimmed)) {
        add({ kind: 'unsupported', line: 1, label: 'PuTTY private key', message: 'This is a PuTTY private key (.ppk). In PuTTYgen, use Conversions → Export OpenSSH key (or run puttygen key.ppk -O private-openssh -o id_key), then open that file here.' })
        return { items, errors, notices }
    }

    for (let i = 0; i < lines.length; i++) {
        if (items.length >= MAX_ITEMS) {
            notices.push(`Only the first ${MAX_ITEMS.toLocaleString('en-US')} entries are shown.`)
            break
        }
        const lineNo = i + 1
        const line = lines[i].trim()
        if (!line || line.startsWith('#')) continue

        const pem = PEM_BEGIN.exec(line)
        const rfc = !pem && RFC4716_BEGIN.exec(line)
        if (pem || rfc) {
            const label = pem ? pem[1] : `SSH2 ${rfc[1]} KEY`
            const endLine = pem ? `-----END ${label}-----` : `---- END ${label} ----`
            let j = i + 1
            while (j < lines.length && lines[j].trim() !== endLine && !PEM_BEGIN.test(lines[j].trim()) && !RFC4716_BEGIN.test(lines[j].trim())) j++
            if (j >= lines.length || lines[j].trim() !== endLine) {
                addError(lineNo, `The ${label} block on line ${lineNo} has no END line: the text looks cut off. Paste the whole block, from BEGIN to END.`)
                i = j - 1
                continue
            }
            const blockLines = lines.slice(i + 1, j)
            try {
                const item = pem ? inspectPemBlock(label, blockLines) : inspectRfc4716(rfc[1], blockLines)
                // The block itself, for handing a certificate or a PEM private key to the right place
                if (item.kind === 'x509' || item.kind === 'pemPrivate') item.raw = lines.slice(i, j + 1).map(l => l.trim()).join('\n')
                add({ ...item, line: lineNo })
            } catch (error) {
                if (label === 'OPENSSH PRIVATE KEY') add({ kind: 'privateKey', line: lineNo, privateKey: null, error: error.message })
                else addError(lineNo, error.message)
            }
            i = j
            continue
        }
        if (/^-----END /.test(line) || /^---- END /.test(line)) {
            addError(lineNo, 'An END line without its BEGIN line: the text looks cut off at the start.')
            continue
        }

        try {
            if (/^AAAA[A-Za-z0-9+/]+=*$/.test(line) && line.length > 40) {
                // Bare Base64 key data without the type in front
                const key = parsePublicKeyBlob(decodeKeyBase64(line), { what: 'The key data' })
                add({ kind: 'key', line: lineNo, key, comment: '', keygenComment: null, bare: true })
                continue
            }
            add({ ...parseKeyLine(line, hint), line: lineNo })
        } catch (error) {
            if (!(error instanceof SshFormatError)) throw error
            addError(lineNo, error.message)
        }
    }
    return { items, errors, notices }
}
