import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { bcryptPbkdf, bcryptPbkdfAsync } from './sshBcrypt.js'
import {
    OPENSSH_MAGIC,
    SshReader,
    SshWriter,
    describeOpenSshPrivateKey,
    formatPublicKeyLine,
    inspectSsh,
    keyFingerprints,
    keyFromJwk,
    keyToSpki,
} from './ssh.js'
import {
    DEFAULT_KDF_ROUNDS,
    convertPrivateKey,
    encodeOpenSshPrivateKey,
    generateSshKeyPair,
    opensshKeyFromJwk,
    opensshPem,
} from './sshPrivate.js'

// Fixtures: tests/fixtures/ssh (see generate.sh). The encrypted test keys use
// the passphrase "test-passphrase".

// ssh-keygen -y -f <PEM private key> (OpenSSH_9.6p1)
const KEYGEN_Y = {
    'test-key-pkcs1-rsa.pem': 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC30Mq6PDxZAwEJ/fA8189pLmoZ5j8Jjl/+5dMoN6vfM70yLE0zWS0zmQOVa0cXhYTyTytmhUTKh5SSc+kLh3UbmDHMaS1UhCulQ7hcBYRD39mfpuQ+iIc9NJDKm4E3eUWCsf2/FI4ZjOr0Lp8VeXRKhL3hXPG+Yrdwl0VpOua8+iROdbaQ84klsV6Y1AdNkICekpC3QUmoq46ppwTtLWT6DYD6esola83y6xebWHOjg2Xd33AmGsgU0vu3dTtc03EONtVVTe1P4CjAmPN/sfuL3wCLUUOn+40w9RbHwU8tBZzKrKO4K49KtyofWjmj9gdhW07zC0vPxkBPQFM6l8ZL',
    'test-key-pkcs8-p-256.pem': 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBItlQhq41cYKhRGqQlaJXoOzDm/c7bk3zkbWxdd3zl7xEkPcquumUjXGTwoUGdORp98kpvlIgwHzFt3+aCIKVPE=',
    'test-key-pkcs8-p-384.pem': 'ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBFMwo1sff3SLfZdl1EwWJ+3KdRPoDX9Gvzwf7xUTp9oodB4EJcQTX79zBBP62TPT93ArYeO6hKQxZ2BSEFlxJT6dJvV6KnLOMqdpoibGyOzF3s6pZhGo7n3EDSzpklE0iQ==',
    'test-key-pkcs8-p-521.pem': 'ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjEAAAAIbmlzdHA1MjEAAACFBACcT1kwf1f7/ZkQP5iG7DE3GydteZhTxa5TFIGuVCiRxzl991gVTjT59tvK0prUt81Itkge0mYgYrXpY6ChPfKVJQBokWUTmFF6A8TRsMBXDVSW97FyOvLUlJij2KCBhWxYCZGuRQ0L//e1isPEg1ho6kHS+t+FPg2WyX+MMLiGcSIs1w==',
    'test-key-pkcs8-rsa.pem': 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC30Mq6PDxZAwEJ/fA8189pLmoZ5j8Jjl/+5dMoN6vfM70yLE0zWS0zmQOVa0cXhYTyTytmhUTKh5SSc+kLh3UbmDHMaS1UhCulQ7hcBYRD39mfpuQ+iIc9NJDKm4E3eUWCsf2/FI4ZjOr0Lp8VeXRKhL3hXPG+Yrdwl0VpOua8+iROdbaQ84klsV6Y1AdNkICekpC3QUmoq46ppwTtLWT6DYD6esola83y6xebWHOjg2Xd33AmGsgU0vu3dTtc03EONtVVTe1P4CjAmPN/sfuL3wCLUUOn+40w9RbHwU8tBZzKrKO4K49KtyofWjmj9gdhW07zC0vPxkBPQFM6l8ZL',
    'test-key-sec1-p-256.pem': 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBItlQhq41cYKhRGqQlaJXoOzDm/c7bk3zkbWxdd3zl7xEkPcquumUjXGTwoUGdORp98kpvlIgwHzFt3+aCIKVPE=',
}

const FIXTURES = new URL('../../tests/fixtures/ssh/', import.meta.url)
const read = (name) => readFileSync(new URL(name, FIXTURES), 'utf8').replace(/\r\n/g, '\n') // LF, as .gitattributes checks them out
const PASSPHRASE = 'test-passphrase'
const utf8 = (text) => new TextEncoder().encode(text)
const pemBytes = (pem) => new Uint8Array(Buffer.from(pem.split(/\r?\n/).filter(l => l && !l.startsWith('-----')).join(''), 'base64'))
const spkiDer = (pem) => Buffer.from(pemBytes(pem))

// The parts of an openssh-key-v1 file
function outerFields(bytes) {
    const r = new SshReader(bytes.subarray(OPENSSH_MAGIC.length))
    const cipher = r.name()
    const kdf = r.name()
    const options = new SshReader(r.string())
    const count = r.u32()
    const publicBlob = r.string()
    const section = r.string()
    return { cipher, kdf, salt: kdf === 'bcrypt' ? options.string() : null, rounds: kdf === 'bcrypt' ? options.u32() : null, count, publicBlob, section }
}

// Decrypts an encrypted key with our bcrypt_pbkdf and Node's AES, and returns
// it as an unencrypted file (so describeOpenSshPrivateKey can check it)
function decryptKey(bytes, passphrase) {
    const outer = outerFields(bytes)
    const derived = bcryptPbkdf(utf8(passphrase), outer.salt, 48, outer.rounds)
    const decipher = createDecipheriv('aes-256-ctr', derived.subarray(0, 32), derived.subarray(32, 48))
    const plain = new Uint8Array(Buffer.concat([decipher.update(outer.section), decipher.final()]))
    const file = new SshWriter().raw(OPENSSH_MAGIC).string('none').string('none').string(new Uint8Array(0)).u32(1).string(outer.publicBlob).string(plain).bytes()
    return describeOpenSshPrivateKey(file)
}

const nodeJwk = (type, options) => generateKeyPairSync(type, options).privateKey.export({ format: 'jwk' })

describe('bcrypt_pbkdf', () => {
    it('decrypts keys that ssh-keygen encrypted (24 and 8 rounds)', () => {
        const ed = decryptKey(pemBytes(read('test-key-ed25519-encrypted')), PASSPHRASE)
        expect(ed).toMatchObject({ comment: 'test encrypted ed25519', damage: null })
        expect(formatPublicKeyLine(ed.publicKey, ed.comment)).toBe(read('test-key-ed25519-encrypted.pub').trim())
        const rsa = decryptKey(pemBytes(read('test-key-rsa-encrypted')), PASSPHRASE)
        expect(rsa).toMatchObject({ comment: 'test encrypted rsa', damage: null })
        expect(outerFields(pemBytes(read('test-key-rsa-encrypted'))).rounds).toBe(8)
    })

    it('gets garbage from the wrong passphrase', () => {
        expect(decryptKey(pemBytes(read('test-key-ed25519-encrypted')), 'wrong passphrase').damage).toMatch(/check numbers differ/)
    })

    it('gives the same bytes synchronously and step by step', async () => {
        const salt = new Uint8Array(16).map((_, i) => i * 7)
        const progress = []
        const sync = bcryptPbkdf(utf8('pässwörd ✓'), salt, 48, 3)
        const steps = await bcryptPbkdfAsync(utf8('pässwörd ✓'), salt, 48, 3, { onProgress: (p) => progress.push(p) })
        expect(Buffer.from(steps)).toEqual(Buffer.from(sync))
        expect(progress.at(-1)).toBe(1)
        expect(progress).toEqual([...progress].sort((a, b) => a - b))
        // Different lengths and salts give unrelated keys
        expect(Buffer.from(bcryptPbkdf(utf8('x'), salt, 64, 1)).subarray(0, 32)).not.toEqual(Buffer.from(bcryptPbkdf(utf8('x'), salt, 32, 1)))
    })

    it('refuses what OpenBSD’s bcrypt_pbkdf refuses', () => {
        const salt = new Uint8Array(16)
        expect(() => bcryptPbkdf(new Uint8Array(0), salt, 48, 16)).toThrow(/non-empty passphrase/)
        expect(() => bcryptPbkdf(utf8('x'), new Uint8Array(0), 48, 16)).toThrow(/salt/)
        expect(() => bcryptPbkdf(utf8('x'), salt, 48, 0)).toThrow(/at least 1 round/)
        expect(() => bcryptPbkdf(utf8('x'), salt, 1025, 1)).toThrow(/1 to 1024 bytes/)
    })
})

describe('OpenSSH private key files', () => {
    it('are built like ssh-keygen writes them', async () => {
        const ssh = opensshKeyFromJwk(nodeJwk('ed25519'))
        const pem = await encodeOpenSshPrivateKey({ ...ssh, comment: 'unit test ✓' })
        const lines = pem.trim().split('\n')
        expect(lines[0]).toBe('-----BEGIN OPENSSH PRIVATE KEY-----')
        expect(lines.at(-1)).toBe('-----END OPENSSH PRIVATE KEY-----')
        expect(lines.slice(1, -2).every(l => l.length === 70)).toBe(true)
        const described = describeOpenSshPrivateKey(pemBytes(pem))
        expect(described).toMatchObject({ cipher: 'none', kdf: 'none', encrypted: false, comment: 'unit test ✓', damage: null })
        expect(Buffer.from(described.publicKey.blob)).toEqual(Buffer.from(ssh.publicBlob))
        expect(outerFields(pemBytes(pem)).section.length % 8).toBe(0)
    })

    it('are encrypted with bcrypt and aes256-ctr when there is a passphrase', async () => {
        const ssh = opensshKeyFromJwk(nodeJwk('ec', { namedCurve: 'P-384' }))
        const pem = await encodeOpenSshPrivateKey({ ...ssh, comment: 'with passphrase', passphrase: PASSPHRASE, rounds: 4 })
        expect(describeOpenSshPrivateKey(pemBytes(pem))).toMatchObject({ cipher: 'aes256-ctr', kdf: 'bcrypt', rounds: 4, saltLength: 16, encrypted: true, comment: null, damage: null })
        expect(outerFields(pemBytes(pem)).section.length % 16).toBe(0)
        expect(decryptKey(pemBytes(pem), PASSPHRASE)).toMatchObject({ comment: 'with passphrase', damage: null })
        expect(DEFAULT_KDF_ROUNDS).toBe(24) // ssh-keygen 9.x
    })

    it('come from private JWKs, which must be complete and consistent', () => {
        for (const [type, options] of [['ed25519'], ['ec', { namedCurve: 'P-256' }], ['ec', { namedCurve: 'P-521' }], ['rsa', { modulusLength: 2048 }]]) {
            const jwk = nodeJwk(type, options)
            const ssh = opensshKeyFromJwk(jwk)
            const publicJwk = createPublicKey({ key: jwk, format: 'jwk' }).export({ format: 'jwk' })
            expect(Buffer.from(ssh.publicBlob)).toEqual(Buffer.from(keyFromJwk(publicJwk).blob))
        }
        const rsa = nodeJwk('rsa', { modulusLength: 2048 })
        expect(() => opensshKeyFromJwk({ ...rsa, d: undefined })).toThrow(/no private part/)
        expect(() => opensshKeyFromJwk({ ...rsa, p: undefined })).toThrow(/primes p and q/)
        expect(() => opensshKeyFromJwk({ ...rsa, q: rsa.p, p: rsa.q })).toThrow(/qi isn’t q⁻¹ mod p/)
        expect(() => opensshKeyFromJwk({ ...rsa, d: nodeJwk('rsa', { modulusLength: 2048 }).d })).toThrow(/private exponent/)
        expect(() => opensshKeyFromJwk({ ...nodeJwk('ec', { namedCurve: 'secp256k1' }) })).toThrow(/P-256, P-384 and P-521/)
        expect(() => opensshKeyFromJwk(nodeJwk('x25519'))).toThrow(/OpenSSH has no X25519 keys/)
    })
})

describe('generating key pairs', () => {
    const cases = [
        { algorithm: 'ed25519', type: 'ssh-ed25519', bits: 256, file: 'id_ed25519' },
        { algorithm: 'ecdsa', curve: 'P-256', type: 'ecdsa-sha2-nistp256', bits: 256, file: 'id_ecdsa' },
        { algorithm: 'ecdsa', curve: 'P-384', type: 'ecdsa-sha2-nistp384', bits: 384, file: 'id_ecdsa' },
        { algorithm: 'ecdsa', curve: 'P-521', type: 'ecdsa-sha2-nistp521', bits: 521, file: 'id_ecdsa' },
        { algorithm: 'rsa', bits: 2048, type: 'ssh-rsa', file: 'id_rsa' },
        { algorithm: 'rsa', bits: 3072, type: 'ssh-rsa', file: 'id_rsa' },
        { algorithm: 'rsa', bits: 4096, type: 'ssh-rsa', file: 'id_rsa' },
    ]
    for (const c of cases) {
        it(`makes ${c.type} ${c.bits} keys whose every form is the same key`, async () => {
            const result = await generateSshKeyPair({ algorithm: c.algorithm, curve: c.curve, bits: c.bits, comment: ' me@example.test\n' })
            expect(result.key.type).toBe(c.type)
            expect(result.key.bits).toBe(c.bits)
            expect(result.fileName).toBe(c.file)
            expect(result.comment).toBe('me@example.test')
            expect(result.publicLine).toBe(formatPublicKeyLine(result.key, 'me@example.test'))
            // The public key line, the OpenSSH private key, PKCS#8, SPKI and both JWKs hold one key
            const [line] = inspectSsh(result.publicLine).items
            expect(Buffer.from(line.key.blob)).toEqual(Buffer.from(result.key.blob))
            const described = describeOpenSshPrivateKey(pemBytes(result.privateKey))
            expect(described).toMatchObject({ cipher: 'none', comment: 'me@example.test', damage: null })
            expect(Buffer.from(described.publicKey.blob)).toEqual(Buffer.from(result.key.blob))
            const fromPkcs8 = createPublicKey(createPrivateKey(result.pkcs8Pem)).export({ type: 'spki', format: 'der' })
            expect(fromPkcs8).toEqual(spkiDer(result.spkiPem))
            expect(Buffer.from(keyToSpki(result.key))).toEqual(spkiDer(result.spkiPem))
            expect(createPublicKey({ key: JSON.parse(result.publicJwk), format: 'jwk' }).export({ type: 'spki', format: 'der' })).toEqual(fromPkcs8)
            const privateJwk = JSON.parse(result.privateJwk)
            expect(privateJwk.d).toBeTruthy()
            expect(Object.keys(privateJwk)).not.toContain('key_ops')
            expect(createPublicKey(createPrivateKey({ key: privateJwk, format: 'jwk' })).export({ type: 'spki', format: 'der' })).toEqual(fromPkcs8)
        }, 60_000)
    }

    it('protects the OpenSSH key with a passphrase', async () => {
        const result = await generateSshKeyPair({ algorithm: 'ed25519', passphrase: PASSPHRASE, rounds: 6, comment: 'protected' })
        expect(result).toMatchObject({ encrypted: true, rounds: 6 })
        expect(describeOpenSshPrivateKey(pemBytes(result.privateKey))).toMatchObject({ encrypted: true, cipher: 'aes256-ctr', rounds: 6 })
        expect(decryptKey(pemBytes(result.privateKey), PASSPHRASE)).toMatchObject({ comment: 'protected', damage: null })
    })

    it('refuses options it doesn’t offer', async () => {
        await expect(generateSshKeyPair({ algorithm: 'rsa', bits: 1024 })).rejects.toThrow(/Unsupported RSA size/)
        await expect(generateSshKeyPair({ algorithm: 'ecdsa', curve: 'secp256k1' })).rejects.toThrow(/Unsupported curve/)
        await expect(generateSshKeyPair({ algorithm: 'dsa' })).rejects.toThrow(/Unknown key type/)
    })
})

describe('converting PEM and JWK private keys', () => {
    for (const name of Object.keys(KEYGEN_Y)) {
        it(`turns ${name} into the key ssh-keygen -y reads from it`, async () => {
            const result = await convertPrivateKey(read(name), { comment: 'converted' })
            expect(result.publicLine).toBe(`${KEYGEN_Y[name]} converted`)
            expect(describeOpenSshPrivateKey(pemBytes(result.privateKey))).toMatchObject({ comment: 'converted', damage: null })
        })
    }

    it('converts an OpenSSL Ed25519 key (which ssh-keygen 9.6 can’t read)', async () => {
        const result = await convertPrivateKey(read('test-key-pkcs8-ed25519.pem'))
        const x = createPublicKey(read('test-key-pkcs8-ed25519.pem')).export({ format: 'jwk' }).x
        expect(Buffer.from(result.key.fields.pk).toString('base64url')).toBe(x)
        expect(result).toMatchObject({ source: 'PKCS#8', comment: '' })
    })

    it('converts a private JWK, with a passphrase', async () => {
        const jwk = createPrivateKey(read('test-key-pkcs8-p-384.pem')).export({ format: 'jwk' })
        const result = await convertPrivateKey(JSON.stringify(jwk), { comment: 'from jwk', passphrase: PASSPHRASE, rounds: 2 })
        expect(result.publicLine).toBe(`${KEYGEN_Y['test-key-pkcs8-p-384.pem']} from jwk`)
        expect(result).toMatchObject({ source: 'JWK', encrypted: true })
        expect(decryptKey(pemBytes(result.privateKey), PASSPHRASE)).toMatchObject({ comment: 'from jwk', damage: null })
    })

    it('says why a key can’t be converted', async () => {
        const fails = (text) => expect(convertPrivateKey(text)).rejects
        await fails(read('test-key-pkcs8-encrypted.pem')).toThrow(/encrypted\. Decrypt it first/)
        await fails(read('test-key-pkcs8-ed448.pem')).toThrow(/Ed448/)
        await fails(read('test-key-ed25519')).toThrow(/already an OpenSSH private key/)
        await fails(read('test-key-rsa-2048.pub.pem')).toThrow(/isn’t a private key this converter reads/)
        await fails('hello').toThrow(/No PEM private key found/)
        await fails('').toThrow(/Paste a private key/)
        await fails('{"kty": "EC"').toThrow(/isn’t valid JSON/)
        await fails(JSON.stringify(createPublicKey(read('test-key-pkcs8-p-256.pem')).export({ format: 'jwk' }))).toThrow(/no private part/)
        // A JWK whose public part belongs to another key
        const a = createPrivateKey(read('test-key-pkcs8-p-256.pem')).export({ format: 'jwk' })
        const b = nodeJwk('ec', { namedCurve: 'P-256' })
        await fails(JSON.stringify({ ...a, x: b.x, y: b.y })).toThrow(/doesn’t match its private part|couldn’t use the key/)
        const lines = read('test-key-pkcs8-rsa.pem').trim().split('\n')
        await fails([...lines.slice(0, 5), lines.at(-1)].join('\n')).toThrow(/isn’t valid DER|isn’t valid Base64/)
    })
})

// Optional round trip through the ssh-keygen on this machine (skipped when there is none)
function findSshKeygen() {
    const candidates = [process.env.SSH_KEYGEN, process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/ssh-keygen.exe' : null, 'ssh-keygen'].filter(Boolean)
    for (const bin of candidates) {
        const result = spawnSync(bin, ['-?'], { encoding: 'utf8' })
        if (!result.error && /usage: ssh-keygen/.test(`${result.stdout}${result.stderr}`)) return bin
    }
    return null
}
const SSH_KEYGEN = findSshKeygen()

describe.skipIf(!SSH_KEYGEN)('round trip through this machine’s ssh-keygen', () => {
    let dir
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'vibe-ssh-'))
        writeFileSync(join(dir, 'message.txt'), 'signed by a generated key\n')
    })
    afterAll(() => rmSync(dir, { recursive: true, force: true }))
    // Relative names with cwd: the MSYS ssh-keygen mangles quotes in absolute paths
    const keygen = (args, input) => spawnSync(SSH_KEYGEN, args, { encoding: 'utf8', cwd: dir, input })
    const save = (name, text) => {
        writeFileSync(join(dir, name), text)
        chmodSync(join(dir, name), 0o600) // ssh-keygen refuses private keys others can read
        return name
    }

    const cases = [
        { algorithm: 'ed25519' },
        { algorithm: 'ecdsa', curve: 'P-256' },
        { algorithm: 'ecdsa', curve: 'P-384' },
        { algorithm: 'ecdsa', curve: 'P-521' },
        { algorithm: 'rsa', bits: 2048 },
        { algorithm: 'rsa', bits: 3072 },
        { algorithm: 'ed25519', passphrase: PASSPHRASE },
        { algorithm: 'rsa', bits: 2048, passphrase: 'pässwörd ✓', rounds: 5 },
    ]
    for (const [i, c] of cases.entries()) {
        it(`loads, signs and verifies with a generated ${[c.algorithm, c.curve ?? c.bits].filter(Boolean).join(' ')} key${c.passphrase ? ' with a passphrase' : ''}`, async () => {
            const result = await generateSshKeyPair({ ...c, comment: `generated ${i}` })
            const file = save(`generated-${i}`, result.privateKey)
            const derived = keygen(['-y', '-P', c.passphrase ?? '', '-f', file])
            expect(derived.stderr).toBe('')
            expect(derived.stdout.trim()).toBe(result.publicLine)
            const sign = keygen(['-Y', 'sign', '-f', file, '-P', c.passphrase ?? '', '-n', 'test', 'message.txt'])
            expect(sign.status, sign.stderr).toBe(0)
            save('allowed_signers', `signer ${result.publicLine}\n`)
            const verify = keygen(['-Y', 'verify', '-f', 'allowed_signers', '-I', 'signer', '-n', 'test', '-s', 'message.txt.sig'], readFileSync(join(dir, 'message.txt')))
            expect(verify.status, verify.stderr).toBe(0)
            expect(verify.stdout).toContain(keyFingerprints(result.key).sha256)
            rmSync(join(dir, 'message.txt.sig'))
        }, 60_000)
    }

    for (const name of Object.keys(KEYGEN_Y)) {
        it(`gives ${name} the same fingerprint after conversion`, async () => {
            const original = save(name, read(name))
            const result = await convertPrivateKey(read(name), { comment: 'converted' })
            const converted = save(`${name}.openssh`, result.privateKey)
            expect(keygen(['-y', '-f', converted]).stdout.trim()).toBe(result.publicLine)
            const fingerprint = (file) => keygen(['-lf', file]).stdout.split(' ')[1]
            expect(fingerprint(converted)).toBe(fingerprint(original))
            expect(fingerprint(converted)).toBe(keyFingerprints(result.key).sha256)
        })
    }

    it('loads a converted Ed25519 key', async () => {
        const result = await convertPrivateKey(read('test-key-pkcs8-ed25519.pem'), { comment: 'ed25519 from openssl', passphrase: PASSPHRASE, rounds: 3 })
        const file = save('converted-ed25519', result.privateKey)
        expect(keygen(['-y', '-P', PASSPHRASE, '-f', file]).stdout.trim()).toBe(result.publicLine)
    })

    for (const name of ['test-key-ed25519', 'test-key-rsa-3072', 'test-key-dsa']) {
        it(`reads ssh-keygen’s own ${name} the same way`, ({ skip }) => {
            const file = save(name, read(name))
            const theirs = keygen(['-y', '-f', file])
            // OpenSSH 10 dropped DSA, so newer versions can't read this one
            if (name === 'test-key-dsa' && theirs.status !== 0) skip()
            const [{ privateKey }] = inspectSsh(read(name)).items
            expect(theirs.stdout.trim()).toBe(formatPublicKeyLine(privateKey.publicKey, privateKey.comment))
        })
    }
})

// opensshPem is what the page downloads; keep its armour exact
it('wraps OpenSSH armour like ssh-keygen', () => {
    expect(opensshPem(new Uint8Array(54))).toBe(`-----BEGIN OPENSSH PRIVATE KEY-----\n${'A'.repeat(70)}\nAA\n-----END OPENSSH PRIVATE KEY-----\n`)
})
