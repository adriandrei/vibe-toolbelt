// OpenSSH private keys (openssh-key-v1), made on this device:
//
//   generateSshKeyPair({ algorithm, curve, bits, comment, passphrase })
//       → a new key pair with WebCrypto, in OpenSSH, PEM and JWK forms
//   convertPrivateKey(text, { comment, passphrase })
//       → a PEM private key (PKCS#8, PKCS#1 RSA, SEC 1 EC) or a private JWK
//         rewritten as an OpenSSH private key
//   encodeOpenSshPrivateKey(…) → the "BEGIN OPENSSH PRIVATE KEY" file itself
//
// A passphrase encrypts the key the way ssh-keygen does: bcrypt_pbkdf
// (./sshBcrypt.js) derives an AES-256-CTR key and IV. Private numbers only
// pass through memory here; nothing is stored or sent anywhere.
import {
    CLASS_CONTEXT,
    TAG,
    integerBytes,
    parseDer,
    readBitString,
    readOid,
    readSmallInteger,
} from './asn1.js'
import { base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url, concatBytes } from './encoding.js'
import { pemEncode } from './pem.js'
import { bcryptPbkdfAsync } from './sshBcrypt.js'
import {
    CURVES,
    OPENSSH_MAGIC,
    SshFormatError,
    SshWriter,
    buildPublicKeyBlob,
    curveIdFromName,
    formatPublicKeyLine,
    isPrivateJwk,
    parsePublicKeyBlob,
} from './ssh.js'

const fail = (message) => {
    throw new SshFormatError(message)
}

/** ssh-keygen’s default bcrypt rounds for new keys (OpenSSH 9.x; `ssh-keygen -a`). */
export const DEFAULT_KDF_ROUNDS = 24
const SALT_LENGTH = 16

/** What the generator offers. */
export const ALGORITHMS = {
    ed25519: { label: 'Ed25519', file: 'id_ed25519' },
    ecdsa: { label: 'ECDSA', file: 'id_ecdsa' },
    rsa: { label: 'RSA', file: 'id_rsa' },
}
export const RSA_SIZES = [2048, 3072, 4096]
export const EC_CURVES = ['P-256', 'P-384', 'P-521']

const subtle = () => {
    const s = globalThis.crypto?.subtle
    if (!s) fail('WebCrypto isn’t available on this page (it needs HTTPS or localhost).')
    return s
}

const wrap = (text, width) => text.match(new RegExp(`.{1,${width}}`, 'g')) ?? []

/** PEM armour of an OpenSSH private key, wrapped at 70 columns like ssh-keygen. */
export function opensshPem(bytes) {
    return `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrap(bytesToBase64(bytes), 70).join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`
}

const toBytes = (value, what) => {
    if (typeof value !== 'string' || !value) fail(`The key has no “${what}”.`)
    try {
        return base64UrlToBytes(value)
    } catch (error) {
        fail(`The key’s “${what}” isn’t Base64url: ${error.message}.`)
    }
}

const bigint = (bytes) => (bytes.length ? BigInt(`0x${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`) : 0n)

/**
 * The OpenSSH form of a private key given as a private JWK (what WebCrypto
 * exports): { type, publicBlob, privateFields, key }. privateFields are the
 * type-specific values that follow the key type in the private section.
 */
export function opensshKeyFromJwk(jwk) {
    if (!isPrivateJwk(jwk) || jwk.d === undefined) fail('This JWK has no private part (“d”).')
    const w = new SshWriter()
    switch (jwk.kty) {
        case 'RSA': {
            for (const m of ['p', 'q', 'qi']) if (jwk[m] === undefined) fail(`The RSA JWK has no “${m}”: OpenSSH keys need the primes p and q and the coefficient qi.`)
            const [n, e, d, p, q, qi] = ['n', 'e', 'd', 'p', 'q', 'qi'].map(m => toBytes(jwk[m], m))
            checkRsa({ n, e, d, p, q, qi })
            // OpenSSH order: n, e, d, iqmp (q⁻¹ mod p, which is JWK’s qi), p, q
            w.mpint(n).mpint(e).mpint(d).mpint(qi).mpint(p).mpint(q)
            const publicBlob = buildPublicKeyBlob('ssh-rsa', { n, e })
            return { type: 'ssh-rsa', publicBlob, privateFields: w.bytes(), key: parsePublicKeyBlob(publicBlob) }
        }
        case 'EC': {
            const curveId = curveIdFromName(jwk.crv)
            if (!curveId) fail(`OpenSSH only uses the P-256, P-384 and P-521 curves, not ${jwk.crv ?? 'a missing one'}.`)
            const { size } = CURVES[curveId]
            const point = concatBytes(Uint8Array.of(4), toBytes(jwk.x, 'x'), toBytes(jwk.y, 'y'))
            const d = toBytes(jwk.d, 'd')
            if (point.length !== 1 + 2 * size || d.length > size) fail(`The ${jwk.crv} key has the wrong length.`)
            const type = `ecdsa-sha2-${curveId}`
            w.string(curveId).string(point).mpint(d)
            const publicBlob = buildPublicKeyBlob(type, { point })
            return { type, publicBlob, privateFields: w.bytes(), key: parsePublicKeyBlob(publicBlob) }
        }
        case 'OKP': {
            if (jwk.crv !== 'Ed25519') fail(`OpenSSH has no ${jwk.crv ?? 'such'} keys; it uses Ed25519.`)
            const pk = toBytes(jwk.x, 'x')
            const seed = toBytes(jwk.d, 'd')
            if (pk.length !== 32 || seed.length !== 32) fail('An Ed25519 key has a 32-byte public key and a 32-byte seed.')
            // The 64-byte "secret key" is the seed followed by the public key
            w.string(pk).string(concatBytes(seed, pk))
            const publicBlob = buildPublicKeyBlob('ssh-ed25519', { pk })
            return { type: 'ssh-ed25519', publicBlob, privateFields: w.bytes(), key: parsePublicKeyBlob(publicBlob) }
        }
        default:
            return fail(`OpenSSH has no form for “${jwk.kty}” keys.`)
    }
}

// The numbers of an RSA key must fit together, or the key signs garbage
function checkRsa({ n, e, d, p, q, qi }) {
    const [N, E, D, P, Q, QI] = [n, e, d, p, q, qi].map(bigint)
    if (P * Q !== N) fail('The RSA key is damaged: p × q isn’t n.')
    if ((QI * Q) % P !== 1n) fail('The RSA key is damaged: its coefficient qi isn’t q⁻¹ mod p.')
    // e·d ≡ 1 (mod λ(n)), with λ(n) = lcm(p − 1, q − 1)
    const gcd = (a, b) => {
        let [x, y] = [a, b]
        while (y) [x, y] = [y, x % y]
        return x
    }
    const lambda = ((P - 1n) * (Q - 1n)) / gcd(P - 1n, Q - 1n)
    if (E <= 1n || D <= 1n || (E * D) % lambda !== 1n) fail('The RSA key is damaged: its private exponent doesn’t match its public exponent.')
}

// Signs and verifies a random message: proves that an EC or Ed25519 key’s
// public part belongs to its private part (a pasted JWK could mix two keys)
async function checkKeyPair(jwk) {
    const ec = jwk.kty === 'EC'
    const params = ec ? { name: 'ECDSA', namedCurve: jwk.crv } : { name: 'Ed25519' }
    const signParams = ec ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'Ed25519' }
    const publicJwk = ec ? { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y } : { kty: 'OKP', crv: jwk.crv, x: jwk.x }
    let ok
    try {
        const privateKey = await subtle().importKey('jwk', { ...publicJwk, d: jwk.d }, params, false, ['sign'])
        const publicKey = await subtle().importKey('jwk', publicJwk, params, false, ['verify'])
        const message = globalThis.crypto.getRandomValues(new Uint8Array(32))
        ok = await subtle().verify(signParams, publicKey, await subtle().sign(signParams, privateKey, message), message)
    } catch (error) {
        fail(`The browser couldn’t use the key: ${error?.message || error?.name || 'invalid key'}.`)
    }
    if (!ok) fail('The key’s public part doesn’t match its private part.')
}

/**
 * The "BEGIN OPENSSH PRIVATE KEY" file for a key, unencrypted or protected
 * with a passphrase (bcrypt + aes256-ctr, like ssh-keygen).
 */
export async function encodeOpenSshPrivateKey({ type, publicBlob, privateFields, comment = '', passphrase = '', rounds = DEFAULT_KDF_ROUNDS, onProgress }) {
    const encrypted = passphrase.length > 0
    const blockSize = encrypted ? 16 : 8
    const check = globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
    const section = new SshWriter().u32(check).u32(check).string(type).raw(privateFields).string(comment)
    let plain = section.bytes()
    const padding = (blockSize - (plain.length % blockSize)) % blockSize
    plain = concatBytes(plain, Uint8Array.from({ length: padding }, (_, i) => i + 1))

    const out = new SshWriter().raw(OPENSSH_MAGIC)
    if (!encrypted) {
        out.string('none').string('none').string(new Uint8Array(0)).u32(1).string(publicBlob).string(plain)
        return opensshPem(out.bytes())
    }
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_LENGTH))
    const derived = await bcryptPbkdfAsync(new TextEncoder().encode(passphrase), salt, 48, rounds, { onProgress })
    const aesKey = await subtle().importKey('raw', derived.subarray(0, 32), { name: 'AES-CTR' }, false, ['encrypt'])
    const ciphertext = new Uint8Array(await subtle().encrypt({ name: 'AES-CTR', counter: derived.slice(32, 48), length: 128 }, aesKey, plain))
    derived.fill(0)
    plain.fill(0)
    const kdfOptions = new SshWriter().string(salt).u32(rounds).bytes()
    out.string('aes256-ctr').string('bcrypt').string(kdfOptions).u32(1).string(publicBlob).string(ciphertext)
    return opensshPem(out.bytes())
}

// JWKs without WebCrypto’s bookkeeping members (key_ops, ext, alg)
function cleanJwk(jwk, members) {
    return Object.fromEntries(members.filter(m => jwk[m] !== undefined).map(m => [m, jwk[m]]))
}
const PUBLIC_MEMBERS = { RSA: ['kty', 'n', 'e'], EC: ['kty', 'crv', 'x', 'y'], OKP: ['kty', 'crv', 'x'] }
const PRIVATE_MEMBERS = { RSA: ['kty', 'n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'], EC: ['kty', 'crv', 'x', 'y', 'd'], OKP: ['kty', 'crv', 'x', 'd'] }

let ed25519Check = null

/** Resolves to true when this browser’s WebCrypto can make Ed25519 keys. */
export function supportsEd25519() {
    ed25519Check ??= (async () => {
        try {
            await subtle().generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
            return true
        } catch {
            return false
        }
    })()
    return ed25519Check
}

function webCryptoParams(algorithm, { curve, bits }) {
    switch (algorithm) {
        case 'ed25519':
            return { name: 'Ed25519' }
        case 'ecdsa':
            if (!EC_CURVES.includes(curve)) fail(`Unsupported curve ${curve}.`)
            return { name: 'ECDSA', namedCurve: curve }
        case 'rsa':
            if (!RSA_SIZES.includes(bits)) fail(`Unsupported RSA size ${bits}.`)
            return { name: 'RSASSA-PKCS1-v1_5', modulusLength: bits, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256' }
        default:
            return fail(`Unknown key type ${algorithm}.`)
    }
}

/**
 * A new key pair, made with WebCrypto on this device.
 * @returns {Promise<{ key, publicLine, privateKey, pkcs8Pem, spkiPem, publicJwk, privateJwk, fileName, ms, encrypted }>}
 */
export async function generateSshKeyPair({ algorithm = 'ed25519', curve = 'P-256', bits = 3072, comment = '', passphrase = '', rounds = DEFAULT_KDF_ROUNDS, onProgress } = {}) {
    const params = webCryptoParams(algorithm, { curve, bits })
    const started = performance.now()
    let pair
    try {
        pair = await subtle().generateKey(params, true, ['sign', 'verify'])
    } catch (error) {
        if (algorithm === 'ed25519') fail('This browser can’t make Ed25519 keys with WebCrypto. Update it, or choose ECDSA or RSA.')
        throw error
    }
    const ms = performance.now() - started
    const [jwk, pkcs8, spki] = await Promise.all([
        subtle().exportKey('jwk', pair.privateKey),
        subtle().exportKey('pkcs8', pair.privateKey).then(b => new Uint8Array(b)),
        subtle().exportKey('spki', pair.publicKey).then(b => new Uint8Array(b)),
    ])
    const ssh = opensshKeyFromJwk(jwk)
    const cleanComment = String(comment ?? '').replace(/[\r\n]+/g, ' ').trim()
    const privateKey = await encodeOpenSshPrivateKey({ ...ssh, comment: cleanComment, passphrase, rounds, onProgress })
    return {
        algorithm,
        key: ssh.key,
        comment: cleanComment,
        publicLine: formatPublicKeyLine(ssh.key, cleanComment),
        privateKey,
        pkcs8Pem: pemEncode('PRIVATE KEY', pkcs8),
        spkiPem: pemEncode('PUBLIC KEY', spki),
        publicJwk: `${JSON.stringify(cleanJwk(jwk, PUBLIC_MEMBERS[jwk.kty]), null, 2)}\n`,
        privateJwk: `${JSON.stringify(cleanJwk(jwk, PRIVATE_MEMBERS[jwk.kty]), null, 2)}\n`,
        fileName: ALGORITHMS[algorithm].file,
        encrypted: passphrase.length > 0,
        rounds: passphrase.length > 0 ? rounds : null,
        ms,
    }
}

// ---------------------------------------------------------------------------
// PEM private keys → OpenSSH
// ---------------------------------------------------------------------------

const OID_RSA = '1.2.840.113549.1.1.1'
const OID_EC = '1.2.840.10045.2.1'
const OID_ED25519 = '1.3.101.112'
const CURVE_OIDS = { '1.2.840.10045.3.1.7': 'P-256', '1.3.132.0.34': 'P-384', '1.3.132.0.35': 'P-521' }
const OTHER_KEY_OIDS = {
    '1.2.840.113549.1.1.10': 'RSA-PSS keys are restricted to PSS signatures, which SSH doesn’t use.',
    '1.3.101.113': 'OpenSSH doesn’t support Ed448 keys.',
    '1.3.101.110': 'X25519 keys are for key agreement, not SSH.',
    '1.3.101.111': 'X448 keys are for key agreement, not SSH.',
    '1.2.840.10040.4.1': 'DSA keys are obsolete and aren’t converted here.',
}

// RSAPrivateKey (PKCS#1) → the JWK members OpenSSH needs
function rsaJwkFromPkcs1(der) {
    const root = parseDer(der)
    const c = root.children
    if (!root.is(TAG.SEQUENCE) || !c || c.length < 9 || !c.slice(0, 9).every(n => n.is(TAG.INTEGER))) fail('This isn’t an RSA private key: it should hold 9 numbers.')
    if (readSmallInteger(c[0], 255) !== 0) fail('Multi-prime RSA keys can’t be used with OpenSSH.')
    const [n, e, d, p, q, dp, dq, qi] = c.slice(1, 9).map(node => bytesToBase64Url(integerBytes(node)))
    return { kty: 'RSA', n, e, d, p, q, dp, dq, qi }
}

const derLength = (length) => {
    if (length < 0x80) return Uint8Array.of(length)
    const out = []
    for (let n = length; n > 0; n = Math.floor(n / 256)) out.unshift(n & 0xff)
    return Uint8Array.of(0x80 | out.length, ...out)
}
const der = (tag, ...parts) => {
    const content = concatBytes(...parts)
    return concatBytes(Uint8Array.of(tag), derLength(content.length), content)
}
const EC_ALGORITHM = Uint8Array.of(0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01)

// SEC 1 ECPrivateKey → PKCS#8, so WebCrypto can import it
function sec1ToPkcs8(sec1) {
    const root = parseDer(sec1)
    if (!root.is(TAG.SEQUENCE) || !root.children?.[1]?.is(TAG.OCTET_STRING)) fail('This isn’t an EC private key.')
    const params = root.children.find(n => n.tagClass === CLASS_CONTEXT && n.tagNumber === 0)
    const curveNode = params?.constructed ? params.children[0] : null
    if (!curveNode?.is(TAG.OID)) fail('The EC private key doesn’t name its curve.')
    return der(0x30, Uint8Array.of(0x02, 0x01, 0x00), der(0x30, EC_ALGORITHM, curveNode.der), der(0x04, sec1))
}

async function importAsJwk(pkcs8, params) {
    let key
    try {
        key = await subtle().importKey('pkcs8', pkcs8, params, true, ['sign'])
    } catch (error) {
        if (params.name === 'Ed25519' && /not supported|unrecognized|NotSupported/i.test(`${error?.name} ${error?.message}`)) {
            fail('This browser’s WebCrypto can’t read Ed25519 keys. Update it, or use ssh-keygen.')
        }
        fail(`The browser couldn’t read the key: ${error?.message || error?.name || 'invalid key'}.`)
    }
    return subtle().exportKey('jwk', key)
}

/** A private key as a JWK with every member OpenSSH needs (PKCS#8 DER in). */
async function jwkFromPkcs8(der0) {
    let root
    try {
        root = parseDer(der0)
    } catch (error) {
        fail(`The PRIVATE KEY block isn’t valid DER: ${error.message}`)
    }
    const [versionNode, algNode, keyNode] = root.children ?? []
    if (!root.is(TAG.SEQUENCE) || !versionNode?.is(TAG.INTEGER) || !algNode?.is(TAG.SEQUENCE) || !keyNode?.is(TAG.OCTET_STRING)) {
        if (root.is(TAG.SEQUENCE) && root.children?.length === 2 && root.children[1].is(TAG.OCTET_STRING)) fail('This private key is encrypted. Decrypt it first (openssl pkey -in key.pem -out plain.pem), then paste the result.')
        fail('This isn’t a PKCS#8 private key.')
    }
    const oid = readOid(algNode.children[0])
    if (oid === OID_RSA) return rsaJwkFromPkcs1(keyNode.content)
    if (oid === OID_EC) {
        const params = algNode.children[1]
        const curve = params?.is(TAG.OID) ? CURVE_OIDS[readOid(params)] : null
        if (!curve) fail('OpenSSH only uses the P-256, P-384 and P-521 curves, and this key uses another one.')
        return importAsJwk(der0, { name: 'ECDSA', namedCurve: curve })
    }
    if (oid === OID_ED25519) {
        try {
            return await importAsJwk(der0, { name: 'Ed25519' })
        } catch (error) {
            // Without WebCrypto Ed25519, a PKCS#8 v2 key that carries its public key still works
            const publicNode = root.children.find(n => n.tagClass === CLASS_CONTEXT && n.tagNumber === 1)
            const seedNode = parseDer(keyNode.content)
            if (!publicNode || !seedNode.is(TAG.OCTET_STRING)) throw error
            const pk = publicNode.constructed ? readBitString(publicNode.children[0]).bytes : publicNode.content.subarray(1)
            return { kty: 'OKP', crv: 'Ed25519', x: bytesToBase64Url(pk), d: bytesToBase64Url(seedNode.content) }
        }
    }
    return fail(OTHER_KEY_OIDS[oid] ?? `OpenSSH has no form for this key type (${oid}).`)
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----\r?\n([\s\S]*?)\r?\n?-----END \1-----/

/** Reads a private key from PEM text or a JWK: { jwk, source }. Throws SshFormatError. */
export async function readPrivateKeyInput(text) {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) fail('Paste a private key first.')
    if (trimmed.startsWith('{')) {
        let jwk
        try {
            jwk = JSON.parse(trimmed)
        } catch (error) {
            fail(`This looks like a JWK but isn’t valid JSON: ${error.message}`)
        }
        if (!isPrivateJwk(jwk)) fail('This JWK has no private part (“d”).')
        return { jwk, source: 'JWK' }
    }
    const m = PEM_BLOCK.exec(trimmed)
    if (!m) fail('No PEM private key found. Paste the whole block, from “-----BEGIN … PRIVATE KEY-----” to the END line.')
    const [, label, rawBody] = m
    if (/^Proc-Type:.*ENCRYPTED/m.test(rawBody) || label === 'ENCRYPTED PRIVATE KEY') {
        fail('This private key is encrypted. Decrypt it first (openssl pkey -in key.pem -out plain.pem), or convert it with ssh-keygen -p -f key.pem, which asks for the passphrase.')
    }
    const body = rawBody.split(/\r?\n/).filter(l => !/^[A-Za-z-]+:/.test(l)).join('')
    let bytes
    try {
        bytes = base64ToBytes(body)
    } catch (error) {
        fail(`The ${label} block isn’t valid Base64: ${error.message}.`)
    }
    try {
        switch (label) {
            case 'PRIVATE KEY':
                return { jwk: await jwkFromPkcs8(bytes), source: 'PKCS#8' }
            case 'RSA PRIVATE KEY':
                return { jwk: rsaJwkFromPkcs1(bytes), source: 'PKCS#1 (RSA)' }
            case 'EC PRIVATE KEY':
                return { jwk: await jwkFromPkcs8(sec1ToPkcs8(bytes)), source: 'SEC 1 (EC)' }
            case 'OPENSSH PRIVATE KEY':
                return fail('This is already an OpenSSH private key.')
            case 'DSA PRIVATE KEY':
                return fail('DSA keys are obsolete and aren’t converted here.')
            default:
                return fail(`“${label}” isn’t a private key this converter reads. It takes PRIVATE KEY (PKCS#8), RSA PRIVATE KEY and EC PRIVATE KEY blocks, or a private JWK.`)
        }
    } catch (error) {
        if (error instanceof SshFormatError) throw error
        fail(`The ${label} block can’t be read: ${error.message}`)
    }
}

/**
 * A PEM or JWK private key as an OpenSSH private key.
 * @returns {Promise<{ key, publicLine, privateKey, source, comment, encrypted }>}
 */
export async function convertPrivateKey(text, { comment = '', passphrase = '', rounds = DEFAULT_KDF_ROUNDS, onProgress } = {}) {
    const { jwk, source } = await readPrivateKeyInput(text)
    const ssh = opensshKeyFromJwk(jwk)
    if (jwk.kty !== 'RSA') await checkKeyPair(jwk) // RSA keys are checked number by number in opensshKeyFromJwk
    const cleanComment = String(comment ?? '').replace(/[\r\n]+/g, ' ').trim()
    const privateKey = await encodeOpenSshPrivateKey({ ...ssh, comment: cleanComment, passphrase, rounds, onProgress })
    return { key: ssh.key, publicLine: formatPublicKeyLine(ssh.key, cleanComment), privateKey, source, comment: cleanComment, encrypted: passphrase.length > 0 }
}
