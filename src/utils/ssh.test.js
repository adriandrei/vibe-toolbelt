import { describe, it, expect } from 'vitest'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, createHmac, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import {
    CERT_FOREVER,
    SshFormatError,
    SshWriter,
    certificateStatus,
    contentHint,
    describeOpenSshPrivateKey,
    encodeSshString,
    findKnownHostMatches,
    formatCertValidity,
    formatPublicKeyLine,
    formatRfc4716,
    hashHostName,
    inspectSsh,
    keyFingerprints,
    keyFromJwk,
    keyFromSpki,
    keyToJwk,
    keyToPkcs1,
    keyToSpki,
    knownHostsName,
    matchHostList,
    matchPattern,
    parseAuthorizedOptions,
    parseExpiryTime,
    parsePublicKeyBlob,
    randomartTitle,
    verifyCertificateSignature,
} from './ssh.js'

// Every expected string below was printed by ssh-keygen (OpenSSH_9.6p1, the
// one in Git for Windows) for the fixtures in tests/fixtures/ssh, which
// generate.sh makes (it also saves that output in expected/). Regenerating the
// fixtures makes new keys: copy the new output here afterwards.

// ssh-keygen -lvf <file> (OpenSSH_9.6p1)
const KEYGEN_LV = {
    'test-key-ca-ecdsa.pub': `384 SHA256:XSQZtqvVwKSjEJM/HTfWPGdj5RmYM/h527DVt6d7qac test-ca-ecdsa (ECDSA)
+---[ECDSA 384]---+
|    o.    ==o oo.|
|    .o  .===+==.o|
|    .. .o++.o=+oo|
|     .o..o = o..+|
|      ..S + . .+=|
|         o    .oo|
|        .      .o|
|              .o.|
|             E=o |
+----[SHA256]-----+`,
    'test-key-ca-rsa.pub': `2048 SHA256:5N9dktU80BYDoo1CP5fIyc4LbcTlpWPqcurx5FwsiS0 test-ca-rsa (RSA)
+---[RSA 2048]----+
|       .   o +oo.|
|      . = O = .+o|
|       ..% O  ..+|
|       o* = .  o.|
|       .S*    o .|
|        *.+. . o |
|       E O.o. .  |
|        @ o      |
|      .o +       |
+----[SHA256]-----+`,
    'test-key-ca.pub': `256 SHA256:UjDKsPOqXtMZs9G0SsFdj8R3hW/F9jLFHoUg5X+1XSw test-ca-ed25519 (ED25519)
+--[ED25519 256]--+
|  .   o .o..o.o=o|
|   +...oo.o+ o.o*|
|  o oo o....o E+B|
|   o  +..    .o+B|
|    .=.oS     o+o|
|   .o B.       . |
|  .o =           |
| .. .            |
|o.               |
+----[SHA256]-----+`,
    'test-key-dsa.pub': `1024 SHA256:MghLZm1o0E7RTT6kWvOKWCdRKVGOz91dGaaM4/edL0M test-dsa (DSA)
+---[DSA 1024]----+
|..o=o+o     o    |
| .+*o+.  o o o   |
| oX.B o o o o    |
| =.X = + o .     |
|  = = = S o      |
| o + . o . . .E. |
|. . .       ..o  |
|              o. |
|               o.|
+----[SHA256]-----+`,
    'test-key-ecdsa-256-cert.pub': `256 SHA256:e7n3m4NmnArn3s86PssQDol+IXiFqY/QlGluyNP+FM0 test-ecdsa-256 (ECDSA-CERT)
+[ECDSA-CERT 256]-+
|                 |
|     o o         |
|    = o .        |
| . B o = .       |
|  = B = E .      |
|   = = o = o     |
|    o + + *. o   |
|     o . = =X... |
|      .  .=**B*o |
+----[SHA256]-----+`,
    'test-key-ecdsa-256.pub': `256 SHA256:e7n3m4NmnArn3s86PssQDol+IXiFqY/QlGluyNP+FM0 test-ecdsa-256 (ECDSA)
+---[ECDSA 256]---+
|                 |
|     o o         |
|    = o .        |
| . B o = .       |
|  = B = E .      |
|   = = o = o     |
|    o + + *. o   |
|     o . = =X... |
|      .  .=**B*o |
+----[SHA256]-----+`,
    'test-key-ecdsa-384.pub': `384 SHA256:0IfSn2ucV5D0o3BWOFtXgKyUdhva7vr39BTA+QQeFNI test-ecdsa-384 (ECDSA)
+---[ECDSA 384]---+
|           ++B+.o|
|       o .+.@E= .|
|      o +oo==@oo |
|       o oo=+o+. |
|        S o.. .o |
|         . o..  .|
|          =..   o|
|         . .. .o.|
|          .o.. .o|
+----[SHA256]-----+`,
    'test-key-ecdsa-521.pub': `521 SHA256:SqflzE+9wvdLFRmn6FVSnT2YrAh6/F0q8sF4Zqs4FA8 test-ecdsa-521 (ECDSA)
+---[ECDSA 521]---+
|            . +oB|
|       .     = **|
|      o . . o oo.|
|     E o . o o  .|
|      * S . +   .|
|     o % O +   . |
|    . o X.= . .  |
|     ..  =o .o   |
|     .... .o..o. |
+----[SHA256]-----+`,
    'test-key-ed25519-cert.pub': `256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA test-ed25519@example.test (ED25519-CERT)
+-[ED25519-CERT]--+
|      o....+=oo+ |
|       +..+.+Eo.o|
|       .o .+ o= o|
|       .....o..o |
|        Soo oo . |
|       ... =  o +|
|      o o . +..*.|
|     . + . o.+o..|
|      . .  .ooo  |
+----[SHA256]-----+`,
    'test-key-ed25519-encrypted.pub': `256 SHA256:Mp/xVFKqZDanvWBX4lVR2usQCqfYOcKz8mrA+tK+W4s test encrypted ed25519 (ED25519)
+--[ED25519 256]--+
|            . oo.|
|           o . o |
|        =.=.+.. .|
|      .+oB=*. . .|
|  .   o=S==. . . |
|   o   =+B..  o  |
|  o .o .o o    . |
| o .o.+          |
|  +E+o..         |
+----[SHA256]-----+`,
    'test-key-ed25519.pub': `256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA test-ed25519@example.test (ED25519)
+--[ED25519 256]--+
|      o....+=oo+ |
|       +..+.+Eo.o|
|       .o .+ o= o|
|       .....o..o |
|        Soo oo . |
|       ... =  o +|
|      o o . +..*.|
|     . + . o.+o..|
|      . .  .ooo  |
+----[SHA256]-----+`,
    'test-key-rsa-2048.pub': `2048 SHA256:f66yd3FsWnE/26k+oSMscwlgtpl8y8/xbLvZfqMD0tI no comment (RSA)
+---[RSA 2048]----+
|                 |
|                 |
|                 |
|     +        . .|
|    + = S o  . o.|
|     = o + E..=..|
|      o +.= +*. =|
|       =o==*=o =.|
|        **+OB** .|
+----[SHA256]-----+`,
    'test-key-rsa-3072-cert.pub': `3072 SHA256:5oZmnrOF7LFcQp2qtcyfBQn2odW1M/cI2soSG1/M7pw test rsa 3072 with spaces (RSA-CERT)
+-[RSA-CERT 3072]-+
|            .    |
|         . . .   |
|      o o . = .  |
|     . * + = = o |
|      o S . = . .|
|     o * B +     |
|      @ B = .    |
|     @.X + o .   |
|    . @+o   E    |
+----[SHA256]-----+`,
    'test-key-rsa-3072.pub': `3072 SHA256:5oZmnrOF7LFcQp2qtcyfBQn2odW1M/cI2soSG1/M7pw test rsa 3072 with spaces (RSA)
+---[RSA 3072]----+
|            .    |
|         . . .   |
|      o o . = .  |
|     . * + = = o |
|      o S . = . .|
|     o * B +     |
|      @ B = .    |
|     @.X + o .   |
|    . @+o   E    |
+----[SHA256]-----+`,
    'test-key-rsa-encrypted.pub': `2048 SHA256:qbyb9tB0SXSpSavg0G72bqf0ZBoqUq3s8FAGusRJAnw test encrypted rsa (RSA)
+---[RSA 2048]----+
|o         . ..   |
|.. E     ....    |
|..o  .   ..+     |
|+.... o  o+.     |
|.+  o= .S.o      |
|.. o..*+..       |
|. oo ++.+ o      |
|  .++ .*o*.      |
|   ooo===o.      |
+----[SHA256]-----+`,
    'test-key-sk-ecdsa.pub': `256 SHA256:5lkX2EOXAQff9QHQEr0Ddq3rz7T6nv6DiFC/HKNpl6c test-sk-ecdsa (ECDSA-SK)
+-[ECDSA-SK 256]--+
|           oO+*+.|
|           B B.o+|
|          o B + o|
|         .   *   |
|        S o . o  |
|       + o = .   |
|        + = B .. |
|         = * +o.o|
|        . .Eo.*O+|
+----[SHA256]-----+`,
    'test-key-sk-ed25519-cert.pub': `256 SHA256:ghsMsnZQ5YAwLkH/6Gw8iqr7HWTMEJnZvTxSMjS5d0I test-sk-ed25519 (ED25519-SK-CERT)
+[ED25519-SK-CERT-+
|*.oO++           |
|.+*.B.E          |
|ooo. O .         |
|.o.*=.* .        |
|.. oO+.+S        |
|. =o o .         |
|   *o            |
|. o...           |
|B+. .            |
+----[SHA256]-----+`,
    'test-key-sk-ed25519.pub': `256 SHA256:ghsMsnZQ5YAwLkH/6Gw8iqr7HWTMEJnZvTxSMjS5d0I test-sk-ed25519 (ED25519-SK)
+[ED25519-SK 256]-+
|*.oO++           |
|.+*.B.E          |
|ooo. O .         |
|.o.*=.* .        |
|.. oO+.+S        |
|. =o o .         |
|   *o            |
|. o...           |
|B+. .            |
+----[SHA256]-----+`,
}

// ssh-keygen -E md5 -lf <file>
const KEYGEN_MD5 = {
    'test-key-ca-ecdsa.pub': '384 MD5:8a:c2:35:26:99:b2:94:67:09:0b:a4:60:87:16:24:01 test-ca-ecdsa (ECDSA)',
    'test-key-ca-rsa.pub': '2048 MD5:53:35:2a:98:c6:e4:a8:96:85:29:d6:a5:aa:28:2f:fb test-ca-rsa (RSA)',
    'test-key-ca.pub': '256 MD5:41:74:d1:1a:a3:8b:95:74:4b:e3:ab:39:60:93:44:47 test-ca-ed25519 (ED25519)',
    'test-key-dsa.pub': '1024 MD5:70:d0:26:94:c3:2f:0a:6d:ae:46:6a:2b:90:0c:41:f3 test-dsa (DSA)',
    'test-key-ecdsa-256.pub': '256 MD5:90:eb:c9:bc:59:1e:4d:83:d0:01:c9:02:ea:bb:d3:6f test-ecdsa-256 (ECDSA)',
    'test-key-ecdsa-384.pub': '384 MD5:8d:98:ce:bd:87:db:f4:39:1f:53:8b:1b:2e:df:3a:88 test-ecdsa-384 (ECDSA)',
    'test-key-ecdsa-521.pub': '521 MD5:5f:84:10:cf:52:33:40:c4:b2:52:a6:9c:d6:d3:15:62 test-ecdsa-521 (ECDSA)',
    'test-key-ed25519-encrypted.pub': '256 MD5:3c:0b:98:27:eb:43:44:12:26:af:69:f3:c7:0b:f6:9a test encrypted ed25519 (ED25519)',
    'test-key-ed25519.pub': '256 MD5:7a:2e:b1:ee:f8:1e:6a:40:5b:ae:7c:30:63:12:ab:28 test-ed25519@example.test (ED25519)',
    'test-key-rsa-2048.pub': '2048 MD5:10:58:aa:fb:44:08:20:95:17:28:f0:4f:53:41:e1:6d no comment (RSA)',
    'test-key-rsa-3072.pub': '3072 MD5:1b:93:eb:49:0b:cc:c1:91:a2:7f:82:18:76:81:19:cf test rsa 3072 with spaces (RSA)',
    'test-key-rsa-encrypted.pub': '2048 MD5:50:02:87:c6:92:5c:03:16:9a:6e:bb:7b:98:ae:65:20 test encrypted rsa (RSA)',
    'test-key-sk-ecdsa.pub': '256 MD5:40:75:f0:01:83:a3:fa:1f:84:35:6a:d5:d7:e9:db:01 test-sk-ecdsa (ECDSA-SK)',
    'test-key-sk-ed25519.pub': '256 MD5:01:21:b6:fe:37:8c:be:5c:31:27:9e:3e:5b:e5:00:55 test-sk-ed25519 (ED25519-SK)',
}

// TZ=UTC ssh-keygen -Lf <certificate>
const KEYGEN_L = {
    'test-key-ecdsa-256-cert.pub': `test-key-ecdsa-256-cert.pub:
        Type: ecdsa-sha2-nistp256-cert-v01@openssh.com host certificate
        Public key: ECDSA-CERT SHA256:e7n3m4NmnArn3s86PssQDol+IXiFqY/QlGluyNP+FM0
        Signing CA: RSA SHA256:5N9dktU80BYDoo1CP5fIyc4LbcTlpWPqcurx5FwsiS0 (using rsa-sha2-512)
        Key ID: "host.example.test"
        Serial: 7
        Valid: forever
        Principals: 
                host.example.test
                192.0.2.10
        Critical Options: (none)
        Extensions: (none)`,
    'test-key-ed25519-cert.pub': `test-key-ed25519-cert.pub:
        Type: ssh-ed25519-cert-v01@openssh.com user certificate
        Public key: ED25519-CERT SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA
        Signing CA: ED25519 SHA256:UjDKsPOqXtMZs9G0SsFdj8R3hW/F9jLFHoUg5X+1XSw (using ssh-ed25519)
        Key ID: "test-user@example.test"
        Serial: 42
        Valid: from 2025-01-01T00:00:00 to 2035-01-01T00:00:00
        Principals: 
                alice
                bob
        Critical Options: 
                force-command /usr/bin/true
                source-address 192.0.2.0/24,2001:db8::/32
        Extensions: 
                permit-X11-forwarding
                permit-agent-forwarding
                permit-port-forwarding
                permit-pty
                permit-user-rc`,
    'test-key-rsa-3072-cert.pub': `test-key-rsa-3072-cert.pub:
        Type: ssh-rsa-cert-v01@openssh.com user certificate
        Public key: RSA-CERT SHA256:5oZmnrOF7LFcQp2qtcyfBQn2odW1M/cI2soSG1/M7pw
        Signing CA: ECDSA SHA256:XSQZtqvVwKSjEJM/HTfWPGdj5RmYM/h527DVt6d7qac (using ecdsa-sha2-nistp384)
        Key ID: "expired-cert"
        Serial: 18446744073709551615
        Valid: from 2020-01-01T00:00:00 to 2021-01-01T00:00:00
        Principals: 
                carol
        Critical Options: (none)
        Extensions: 
                permit-agent-forwarding
                permit-pty`,
    'test-key-sk-ed25519-cert.pub': `test-key-sk-ed25519-cert.pub:
        Type: sk-ssh-ed25519-cert-v01@openssh.com user certificate
        Public key: ED25519-SK-CERT SHA256:ghsMsnZQ5YAwLkH/6Gw8iqr7HWTMEJnZvTxSMjS5d0I
        Signing CA: ED25519 SHA256:UjDKsPOqXtMZs9G0SsFdj8R3hW/F9jLFHoUg5X+1XSw (using ssh-ed25519)
        Key ID: "sk-cert"
        Serial: 0
        Valid: after 2025-06-01T00:00:00
        Principals: (none)
        Critical Options: (none)
        Extensions: 
                permit-X11-forwarding
                permit-agent-forwarding
                permit-port-forwarding
                permit-pty
                permit-user-rc`,
}

// ssh-keygen -lf <file>
const KEYGEN_LF = {
    'authorized_keys': `256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA alice@laptop (ED25519)
256 SHA256:e7n3m4NmnArn3s86PssQDol+IXiFqY/QlGluyNP+FM0 ci deploy key (ECDSA)
3072 SHA256:5oZmnrOF7LFcQp2qtcyfBQn2odW1M/cI2soSG1/M7pw restrict,pty,expiry-time="20300101" (RSA)
384 SHA256:0IfSn2ucV5D0o3BWOFtXgKyUdhva7vr39BTA+QQeFNI expired key (ECDSA)
256 SHA256:UjDKsPOqXtMZs9G0SsFdj8R3hW/F9jLFHoUg5X+1XSw users CA (ED25519)
256 SHA256:ghsMsnZQ5YAwLkH/6Gw8iqr7HWTMEJnZvTxSMjS5d0I security key (ED25519-SK)
521 SHA256:SqflzE+9wvdLFRmn6FVSnT2YrAh6/F0q8sF4Zqs4FA8 not accepted by sshd (ECDSA)`,
    'known_hosts': `256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA git.example.test,192.0.2.10 (ED25519)
256 SHA256:e7n3m4NmnArn3s86PssQDol+IXiFqY/QlGluyNP+FM0 [ssh.example.test]:2222 (ECDSA)
3072 SHA256:5oZmnrOF7LFcQp2qtcyfBQn2odW1M/cI2soSG1/M7pw wildcard with a comment (RSA)
521 SHA256:SqflzE+9wvdLFRmn6FVSnT2YrAh6/F0q8sF4Zqs4FA8 Mixed.Case.Example.Test (ECDSA)`,
    'known_hosts_hashed': `256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA |1|uk/Dy340xD+bgECVTEQrj2pP6Ug=|JIGaALMbbxaWZmILFWzmIbyjYWw= (ED25519)
256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA |1|5es0fmCo88NkZxm3qRbmXJVU72c=|ROgP57jHCNdx4xqQmTem5k1RNZc= (ED25519)
256 SHA256:e7n3m4NmnArn3s86PssQDol+IXiFqY/QlGluyNP+FM0 |1|+l3VCVF02G99dJPiytPpf9btNkk=|ZghAyjPlrk0kIfR3kIYsok3tyk4= (ECDSA)
3072 SHA256:5oZmnrOF7LFcQp2qtcyfBQn2odW1M/cI2soSG1/M7pw wildcard with a comment (RSA)
521 SHA256:SqflzE+9wvdLFRmn6FVSnT2YrAh6/F0q8sF4Zqs4FA8 |1|lBwV6tkmOgDHIUzgbAaSPRxRl6s=|Zj9Ky+7wdMhbBeQFQIFYVbpYX1U= (ECDSA)`,
    'test-key-ecdsa-521': `521 SHA256:SqflzE+9wvdLFRmn6FVSnT2YrAh6/F0q8sF4Zqs4FA8 test-ecdsa-521 (ECDSA)`,
    'test-key-ed25519-encrypted': `256 SHA256:Mp/xVFKqZDanvWBX4lVR2usQCqfYOcKz8mrA+tK+W4s no comment (ED25519)`,
    'test-key-ed25519': `256 SHA256:vuBxfQZn4L/eTpexxqMUCWoQzBtd3gJ32JRf4GkXptA test-ed25519@example.test (ED25519)`,
    'test-key-rsa-2048': `2048 SHA256:f66yd3FsWnE/26k+oSMscwlgtpl8y8/xbLvZfqMD0tI  (RSA)`,
}

const FIXTURES = new URL('../../tests/fixtures/ssh/', import.meta.url)
const read = (name) => readFileSync(new URL(name, FIXTURES), 'utf8').replace(/\r\n/g, '\n') // LF, as .gitattributes checks them out
const pemDer = (name) => Buffer.from(read(name).split(/\r?\n/).filter(l => l && !l.startsWith('-----')).join(''), 'base64')
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

function decode(text, options) {
    const result = inspectSsh(text, options)
    expect(result.errors).toEqual([])
    return result.items
}
function one(name) {
    const items = decode(read(name), { fileName: name })
    expect(items).toHaveLength(1)
    return items[0]
}
const lv = (item) => {
    const fp = keyFingerprints(item.key, item.keygenComment)
    return `${fp.line}\n${fp.randomart}`
}
const errorsOf = (text, options) => {
    const result = inspectSsh(text, options)
    expect(result.items).toEqual([])
    return result.errors.map(e => e.message).join('\n')
}

// ssh-keygen -L, rebuilt from the parsed fields (times in UTC)
function keygenL(name, key) {
    const c = key.certificate
    const fp = (k) => keyFingerprints(k).sha256
    const options = (list) => list.map(o => `                ${o.name}${o.value === null ? '' : ` ${o.value}`}`).join('\n')
    return [
        `${name}:`,
        `        Type: ${key.type} ${c.type} certificate`,
        `        Public key: ${key.label} ${fp(key)}`,
        `        Signing CA: ${c.caKey.label} ${fp(c.caKey)} (using ${c.signatureType})`,
        `        Key ID: "${c.keyId}"`,
        `        Serial: ${c.serial}`,
        `        Valid: ${formatCertValidity(c, { utc: true })}`,
        `        Principals: ${c.principals.length ? `\n${c.principals.map(p => `                ${p}`).join('\n')}` : '(none)'}`,
        `        Critical Options: ${c.critical.length ? `\n${options(c.critical)}` : '(none)'}`,
        `        Extensions: ${c.extensions.length ? `\n${options(c.extensions)}` : '(none)'}`,
    ].join('\n')
}

// A deterministic generator for the fuzz tests, so a failure can be replayed
function prng(seed) {
    let s = seed >>> 0
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0
        return s / 2 ** 32
    }
}

describe('fingerprints and randomart', () => {
    for (const name of Object.keys(KEYGEN_LV)) {
        it(`match ssh-keygen -lv for ${name}`, () => {
            expect(lv(one(name))).toBe(KEYGEN_LV[name])
        })
    }

    for (const name of Object.keys(KEYGEN_MD5)) {
        it(`match ssh-keygen -E md5 for ${name}`, () => {
            const item = one(name)
            expect(`${item.key.bits} ${keyFingerprints(item.key).md5} ${item.keygenComment ?? 'no comment'} (${item.key.label})`).toBe(KEYGEN_MD5[name])
        })
    }

    it('hash the key without its certificate, as Node computes it', () => {
        for (const name of ['test-key-ed25519.pub', 'test-key-rsa-3072-cert.pub', 'test-key-sk-ecdsa.pub']) {
            const { key } = one(name)
            const plain = name.includes('-cert') ? one(name.replace('-cert', '')).key.blob : Buffer.from(read(name).split(' ')[1], 'base64')
            expect(keyFingerprints(key).sha256).toBe(`SHA256:${createHash('sha256').update(plain).digest('base64').replace(/=+$/, '')}`)
            expect(keyFingerprints(key).md5).toBe(`MD5:${createHash('md5').update(plain).digest('hex').match(/../g).join(':')}`)
        }
    })

    it('fit the title in the 17-character frame like sshkey.c', () => {
        expect(randomartTitle('ED25519', 256)).toBe('[ED25519 256]')
        expect(randomartTitle('ECDSA-CERT', 521)).toBe('[ECDSA-CERT 521]')
        expect(randomartTitle('ED25519-CERT', 256)).toBe('[ED25519-CERT]') // "[ED25519-CERT 256]" is 18 characters
        expect(randomartTitle('ED25519-SK-CERT', 256)).toBe('[ED25519-SK-CERT') // 17 characters: the bracket is cut off
        expect(randomartTitle('RSA', 16384)).toBe('[RSA 16384]')
    })
})

describe('private keys', () => {
    const lf = (name) => {
        const [item] = decode(read(name))
        const p = item.privateKey
        return keyFingerprints(p.publicKey, p.encrypted ? null : p.comment).line
    }

    it('read like ssh-keygen -lf reads a private key on its own', () => {
        for (const name of ['test-key-ed25519', 'test-key-rsa-2048', 'test-key-ed25519-encrypted', 'test-key-ecdsa-521']) {
            expect(lf(name), name).toBe(KEYGEN_LF[name])
        }
    })

    it('describe the encryption without decrypting', () => {
        const [enc] = decode(read('test-key-ed25519-encrypted'))
        expect(enc.privateKey).toMatchObject({ cipher: 'aes256-ctr', kdf: 'bcrypt', rounds: 24, saltLength: 16, encrypted: true, comment: null, damage: null })
        const [rsa] = decode(read('test-key-rsa-encrypted'))
        expect(rsa.privateKey).toMatchObject({ cipher: 'aes256-ctr', kdf: 'bcrypt', rounds: 8, encrypted: true })
        expect(rsa.privateKey.publicKey.bits).toBe(2048)
        const [plain] = decode(read('test-key-ecdsa-384'))
        expect(plain.privateKey).toMatchObject({ cipher: 'none', kdf: 'none', rounds: null, encrypted: false, comment: 'test-ecdsa-384', damage: null })
    })

    it('return only public values', () => {
        for (const name of ['test-key-ed25519', 'test-key-rsa-2048', 'test-key-ecdsa-521', 'test-key-dsa']) {
            const [{ privateKey }] = decode(read(name))
            const blob = Buffer.from(privateKey.publicKey.blob)
            const arrays = []
            const walk = (value, seen = new Set()) => {
                if (value instanceof Uint8Array) arrays.push(value)
                else if (value && typeof value === 'object' && !seen.has(value)) {
                    seen.add(value)
                    for (const v of Object.values(value)) walk(v, seen)
                }
            }
            walk(privateKey)
            expect(arrays.length).toBeGreaterThan(0)
            for (const bytes of arrays) expect(blob.includes(Buffer.from(bytes)), name).toBe(true)
        }
    })

    it('report damage instead of failing', () => {
        const body = pemDer('test-key-ed25519')
        const { publicKey } = describeOpenSshPrivateKey(new Uint8Array(body))
        const damaged = (offset) => {
            const copy = Buffer.from(body)
            copy[offset] ^= 0x01
            return describeOpenSshPrivateKey(new Uint8Array(copy)).damage
        }
        const section = body.indexOf(Buffer.from(publicKey.blob)) + publicKey.blob.length + 4 // after the private part's length
        expect(damaged(section + 3)).toMatch(/two check numbers differ/)
        expect(damaged(body.lastIndexOf('ssh-ed25519') + 10)).toMatch(/It holds a ssh-ed2551\d key, but the file’s public key is ssh-ed25519/)
        expect(damaged(body.lastIndexOf('ssh-ed25519') + 11 + 4 + 4)).toMatch(/public values don’t match/)
        expect(damaged(body.length - 1)).toMatch(/padding is wrong|damaged/) // the last padding byte (or comment byte)
        expect(() => describeOpenSshPrivateKey(new Uint8Array(body.subarray(0, 60)))).toThrow(SshFormatError)
        expect(() => describeOpenSshPrivateKey(new Uint8Array(Buffer.from('not an openssh key at all')))).toThrow(/openssh-key-v1/)
    })
})

describe('certificates', () => {
    const certs = ['test-key-ed25519-cert.pub', 'test-key-ecdsa-256-cert.pub', 'test-key-rsa-3072-cert.pub', 'test-key-sk-ed25519-cert.pub']

    for (const name of certs) {
        it(`match ssh-keygen -L for ${name}`, () => {
            expect(keygenL(name, one(name).key)).toBe(KEYGEN_L[name])
        })
    }

    it('verify the CA signatures (Ed25519, RSA with SHA-512, ECDSA P-384)', async () => {
        for (const name of certs) expect(await verifyCertificateSignature(one(name).key.certificate), name).toEqual({ status: 'valid' })
        // One changed byte in the signed part (the nonce) breaks the signature
        const line = read('test-key-ed25519-cert.pub').split(' ')
        const blob = Buffer.from(line[1], 'base64')
        blob[40] ^= 0x01
        const tampered = parsePublicKeyBlob(new Uint8Array(blob))
        expect((await verifyCertificateSignature(tampered.certificate)).status).toBe('invalid')
    })

    it('tell valid, expired and not yet valid apart (valid_before is exclusive)', () => {
        const user = one('test-key-ed25519-cert.pub').key.certificate
        const utcDay = (ms) => Math.floor(ms / 86_400_000) * 86_400_000
        const status = (cert, iso) => certificateStatus(cert, Date.parse(iso), { startOfDay: utcDay })
        expect(status(user, '2024-12-01T00:00:00Z')).toMatchObject({ state: 'not-yet-valid', text: 'Not yet valid · starts in 31 days' })
        expect(status(user, '2026-12-05T12:00:00Z')).toMatchObject({ state: 'valid', tone: 'success', text: 'Valid · expires in 2,949 days' })
        expect(status(user, '2034-12-31T23:59:59Z')).toMatchObject({ state: 'valid', tone: 'warning', text: 'Valid · expires in 1 day' })
        expect(status(user, '2035-01-01T00:00:00Z')).toMatchObject({ state: 'expired', text: 'Expired today' })
        expect(status(one('test-key-rsa-3072-cert.pub').key.certificate, '2026-12-05T12:00:00Z')).toMatchObject({ state: 'expired', tone: 'danger', text: 'Expired 2,164 days ago' })
        expect(status(one('test-key-ecdsa-256-cert.pub').key.certificate, '1999-01-01T00:00:00Z')).toMatchObject({ state: 'valid', text: 'Valid forever' })
        expect(status(one('test-key-sk-ed25519-cert.pub').key.certificate, '2026-01-01T00:00:00Z')).toMatchObject({ state: 'valid', text: 'Valid · no expiry' })
        expect(status(one('test-key-sk-ed25519-cert.pub').key.certificate, '2025-05-31T23:59:59Z').state).toBe('not-yet-valid')
    })

    it('read the fields ssh-keygen shows', () => {
        const user = one('test-key-ed25519-cert.pub').key
        expect(user.certificate).toMatchObject({ type: 'user', keyId: 'test-user@example.test', serial: 42n, principals: ['alice', 'bob'] })
        expect(user.certificate.critical.map(o => [o.name, o.value])).toEqual([['force-command', '/usr/bin/true'], ['source-address', '192.0.2.0/24,2001:db8::/32']])
        expect(user.certificate.extensions.every(o => o.known && o.value === null)).toBe(true)
        expect(one('test-key-rsa-3072-cert.pub').key.certificate.serial).toBe(18446744073709551615n)
        expect(one('test-key-ecdsa-256-cert.pub').key.certificate.validBefore).toBe(CERT_FOREVER)
        // The certified key itself: same fingerprint as the plain key
        expect(keyFingerprints(user).sha256).toBe(keyFingerprints(one('test-key-ed25519.pub').key).sha256)
        expect(user.warnings).toEqual([])
    })

    it('warn about what OpenSSH refuses', () => {
        // A hand-made certificate with an unknown critical option and a SHA-1 signature
        const ca = one('test-key-ca-rsa.pub').key
        const pk = one('test-key-ed25519.pub').key.fields.pk
        const critical = new SshWriter().string('no-such-option').string(new Uint8Array(0)).bytes()
        const blob = new SshWriter()
            .string('ssh-ed25519-cert-v01@openssh.com').string(new Uint8Array(32)).string(pk)
            .u64(1n).u32(1).string('id').string(encodeSshString('root')).u64(0n).u64(CERT_FOREVER)
            .string(critical).string(new Uint8Array(0)).string(new Uint8Array(0))
            .string(ca.blob).string(new SshWriter().string('ssh-rsa').string(new Uint8Array(256)).bytes())
            .bytes()
        const key = parsePublicKeyBlob(blob)
        expect(key.warnings.map(w => w.text).join('\n')).toMatch(/critical options it doesn’t know: no-such-option/)
        expect(key.warnings.map(w => w.text).join('\n')).toMatch(/ssh-rsa \(SHA-1\)/)
        expect(formatCertValidity(key.certificate)).toBe('forever')
    })
})

describe('authorized_keys', () => {
    const items = () => decode(read('authorized_keys'), { fileName: 'authorized_keys' })

    it('fingerprints every key like ssh-keygen -lf (options are its comment when there is none)', () => {
        expect(items().map(i => keyFingerprints(i.key, i.keygenComment).line).join('\n')).toBe(KEYGEN_LF.authorized_keys)
    })

    it('reads the options sshd applies', () => {
        const [plain, ci, restricted, expired, ca, sk, unknown] = items()
        expect(plain.options).toEqual([])
        expect(plain.comment).toBe('alice@laptop')
        expect(ci.options.map(o => [o.name, o.negated, o.value])).toEqual([
            ['from', false, '192.0.2.0/24,!192.0.2.66'],
            ['command', false, 'echo "hello world"'],
            ['pty', true, null],
            ['port-forwarding', true, null],
        ])
        expect(ci.comment).toBe('ci deploy key')
        expect(restricted.options.map(o => o.name)).toEqual(['restrict', 'pty', 'expiry-time'])
        expect(restricted.options[2].expiry).toMatchObject({ utc: false, text: '20300101' })
        expect(new Date(restricted.options[2].expiry.ms).getFullYear()).toBe(2030)
        expect(expired.options.find(o => o.name === 'expiry-time').expiry).toEqual({ text: '20200101Z', utc: true, ms: Date.UTC(2020, 0, 1), display: '2020-01-01 00:00:00 UTC' })
        expect(restricted.options[2].expiry.display).toBe('2030-01-01 00:00:00')
        expect(expired.options.find(o => o.name === 'environment').value).toBe('GIT_AUTHOR=ci')
        expect(ca.options.map(o => [o.name, o.value])).toEqual([['cert-authority', null], ['principals', 'alice,bob']])
        expect(sk.options.map(o => [o.name, o.negated])).toEqual([['touch-required', true], ['verify-required', false]])
        expect(sk.key.type).toBe('sk-ssh-ed25519@openssh.com')
        expect(unknown.optionsError).toMatch(/“unknown-option” isn’t an option sshd knows/)
        for (const item of [plain, ci, restricted, expired, ca, sk]) expect(item.optionsError).toBeNull()
    })

    it('recognises a pasted authorized_keys file without its name', () => {
        const text = read('authorized_keys')
        expect(contentHint(text.split('\n'))).toBe('authorized_keys')
        expect(decode(text).map(i => i.kind)).toEqual(Array(7).fill('authorized'))
    })

    it('rejects options the way sshd does', () => {
        expect(parseAuthorizedOptions('NO-PTY,No-Agent-Forwarding').options.map(o => o.name)).toEqual(['pty', 'agent-forwarding'])
        expect(parseAuthorizedOptions('command=ls').error).toMatch(/double quotes/)
        expect(parseAuthorizedOptions('command="ls').error).toMatch(/no closing quote/)
        expect(parseAuthorizedOptions('no-pty,').error).toMatch(/end with a comma/)
        expect(parseAuthorizedOptions('no-restrict').error).toMatch(/“no-restrict” isn’t an option/)
        expect(parseAuthorizedOptions('command="a",command="b"').error).toMatch(/more than one command/)
        expect(parseAuthorizedOptions('environment="1X=y"').error).toMatch(/NAME=value/)
        expect(parseAuthorizedOptions('tunnel="x"').error).toMatch(/number/)
        expect(parseAuthorizedOptions('expiry-time="2030"').error).toMatch(/YYYYMMDD/)
        expect(parseAuthorizedOptions('expiry-time="20300231"').error).toMatch(/isn’t a real date/)
        expect(parseAuthorizedOptions('command="x" pty').error).toMatch(/Unexpected “ ”/)
    })

    it('parses expiry times in local time or UTC', () => {
        expect(parseExpiryTime('202512312359Z').ms).toBe(Date.UTC(2025, 11, 31, 23, 59))
        expect(parseExpiryTime('20251231235958UTC').ms).toBe(Date.UTC(2025, 11, 31, 23, 59, 58))
        expect(parseExpiryTime('20251231').ms).toBe(new Date(2025, 11, 31).getTime())
        expect(() => parseExpiryTime('20251301')).toThrow(/isn’t a real date/)
    })
})

describe('known_hosts', () => {
    const plain = () => decode(read('known_hosts'), { fileName: 'known_hosts' })
    const hashed = () => decode(read('known_hosts_hashed'), { fileName: 'known_hosts' })

    it('fingerprints entries like ssh-keygen -lf (which skips marker lines)', () => {
        const lines = (items) => items.filter(i => !i.marker).map(i => keyFingerprints(i.key, i.keygenComment).line).join('\n')
        expect(lines(plain())).toBe(KEYGEN_LF.known_hosts)
        expect(lines(hashed())).toBe(KEYGEN_LF.known_hosts_hashed)
    })

    it('reads host patterns, hashed names and markers', () => {
        const items = plain()
        expect(items.map(i => i.marker)).toEqual([null, null, null, 'cert-authority', 'revoked', null])
        expect(items[2].hosts.patterns).toEqual([{ pattern: '*.wild.example.test', negated: false }, { pattern: 'bad.wild.example.test', negated: true }])
        expect(items[2].comment).toBe('wildcard with a comment')
        const h = hashed()
        expect(h.filter(i => i.hosts.hashed)).toHaveLength(4) // ssh-keygen -H hashes each name of "host,ip" on its own line
        expect(h.every(i => !i.hosts.hashed || (i.hosts.salt.length === 20 && i.hosts.hash.length === 20))).toBe(true)
        expect(contentHint(read('known_hosts_hashed').split('\n'))).toBe('known_hosts')
    })

    // The lines `ssh-keygen -F <host> -f known_hosts_hashed` printed (expected/known_hosts_hashed.F.txt)
    const KEYGEN_F = {
        'git.example.test': [2, 6],
        '192.0.2.10': [3],
        '[ssh.example.test]:2222': [4],
        'ssh.example.test': [6],
        'a.wild.example.test': [5, 6],
        'bad.wild.example.test': [6],
        'revoked.example.test': [6, 7],
        'other.example.test': [6],
        'mixed.case.example.test': [6, 8],
        'nothing.test': [],
    }

    it('finds the entries ssh-keygen -F finds, hashed or not', async () => {
        const items = hashed()
        for (const [host, lines] of Object.entries(KEYGEN_F)) {
            const { matches } = await findKnownHostMatches(items, host, 22)
            const found = [...matches].filter(([, how]) => how === 'match').map(([index]) => items[index].line).sort((a, b) => a - b)
            expect(found, host).toEqual(lines)
        }
        // A negated pattern (!bad.wild.example.test) excludes the host from that line
        const { matches } = await findKnownHostMatches(items, 'bad.wild.example.test')
        expect(matches.get(items.find(i => i.line === 5).index)).toBe('negated')
    })

    it('looks hosts up the way ssh does: lower case, [host]:port for other ports', async () => {
        const items = hashed()
        expect(knownHostsName('SSH.Example.Test', 2222)).toBe('[ssh.example.test]:2222')
        expect(knownHostsName('git.example.test', 22)).toBe('git.example.test')
        expect(knownHostsName('[h.test]:2200', 22)).toBe('[h.test]:2200')
        expect(knownHostsName('  ', 22)).toBe('')
        const lines = async (host, port) => {
            const { matches } = await findKnownHostMatches(items, host, port)
            return [...matches.keys()].map(i => items[i].line).sort((a, b) => a - b)
        }
        expect(await lines('SSH.example.test', 2222)).toEqual([4])
        // ssh-keygen -F compares case-sensitively and finds only line 6; ssh lowercases first
        expect(await lines('Mixed.Case.Example.Test', 22)).toEqual([6, 8])
        expect(await lines('ssh.example.test', 2200)).toEqual([])
    })

    it('hashes host names like ssh-keygen -H (HMAC-SHA1 keyed with the salt)', async () => {
        const line = read('known_hosts_hashed').split('\n')[1]
        const [, , salt] = line.split(' ')[0].split('|')
        const expected = createHmac('sha1', Buffer.from(salt, 'base64')).update('git.example.test').digest('base64')
        expect(await hashHostName(new Uint8Array(Buffer.from(salt, 'base64')), 'git.example.test')).toBe(`|1|${salt}|${expected}`)
        expect(line.startsWith(`|1|${salt}|${expected} `)).toBe(true)
    })

    it('matches glob patterns without backtracking blow-ups', () => {
        expect(matchPattern('a.example.test', '*.example.test')).toBe(true)
        expect(matchPattern('example.test', '*.example.test')).toBe(false)
        expect(matchPattern('host1.test', 'host?.test')).toBe(true)
        expect(matchPattern('host12.test', 'host?.test')).toBe(false)
        expect(matchPattern('anything', '*')).toBe(true)
        expect(matchHostList('a.test', 'b.test,!a.test,*.test')).toBe(-1)
        expect(matchHostList('A.TEST', 'x.test,*.test')).toBe(1)
        const started = performance.now()
        expect(matchPattern('a'.repeat(20000), `${'*a'.repeat(50)}b`)).toBe(false)
        expect(performance.now() - started).toBeLessThan(2000)
    })
})

describe('PEM, RFC 4716 and JWK', () => {
    // ssh-keygen -i -f <file> (expected/*.i.txt)
    it('read PEM and RFC 4716 public keys like ssh-keygen -i', () => {
        const line = (name) => formatPublicKeyLine(one(name).key)
        expect(line('test-key-ecdsa-256.pub.pem')).toBe(read('test-key-ecdsa-256.pub').split(' ').slice(0, 2).join(' '))
        expect(line('test-key-rsa-2048.pub.pem')).toBe(read('expected/test-key-rsa-2048.pub.pem.i.txt').trim())
        expect(line('test-key-rsa-2048.pkcs1.pem')).toBe(read('expected/test-key-rsa-2048.pkcs1.pem.i.txt').trim())
        expect(line('test-key-ecdsa-384.rfc4716.pub')).toBe(read('expected/test-key-ecdsa-384.rfc4716.pub.i.txt').trim())
        expect(one('test-key-ecdsa-384.rfc4716.pub').comment).toBe('384-bit ECDSA test key')
    })

    it('write the same DER as ssh-keygen -e', () => {
        expect(Buffer.from(keyToSpki(one('test-key-ecdsa-256.pub').key))).toEqual(pemDer('test-key-ecdsa-256.pub.pem'))
        expect(Buffer.from(keyToSpki(one('test-key-rsa-2048.pub').key))).toEqual(pemDer('test-key-rsa-2048.pub.pem'))
        expect(Buffer.from(keyToPkcs1(one('test-key-rsa-2048.pub').key))).toEqual(pemDer('test-key-rsa-2048.pkcs1.pem'))
        expect(formatRfc4716(one('test-key-ecdsa-384.pub').key, '384-bit ECDSA test key')).toBe(read('test-key-ecdsa-384.rfc4716.pub'))
    })

    it('make SPKI and JWK that Node reads back as the same key', () => {
        for (const name of ['test-key-ed25519.pub', 'test-key-ecdsa-256.pub', 'test-key-ecdsa-384.pub', 'test-key-ecdsa-521.pub', 'test-key-rsa-3072.pub', 'test-key-ed25519-cert.pub']) {
            const { key } = one(name)
            const spki = Buffer.from(keyToSpki(key))
            const { jwk } = keyToJwk(key)
            expect(createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' }), name).toEqual(spki)
            expect(createPublicKey({ key: spki, format: 'der', type: 'spki' }).export({ format: 'jwk' }), name).toEqual(jwk)
            expect(b64(keyFromJwk(jwk).blob), name).toBe(b64(key.plainBlob))
            expect(b64(keyFromSpki(new Uint8Array(spki)).blob), name).toBe(b64(key.plainBlob))
        }
        const dsa = createPublicKey({ key: Buffer.from(keyToSpki(one('test-key-dsa.pub').key)), format: 'der', type: 'spki' })
        expect(dsa.asymmetricKeyType).toBe('dsa')
        expect(dsa.asymmetricKeyDetails.modulusLength).toBe(1024)
    })

    it('read an OpenSSL Ed25519 public key', () => {
        const node = createPublicKey(read('test-key-pkcs8-ed25519.pub.pem')).export({ format: 'jwk' })
        const { key } = one('test-key-pkcs8-ed25519.pub.pem')
        expect(key.type).toBe('ssh-ed25519')
        expect(Buffer.from(key.fields.pk).toString('base64url')).toBe(node.x)
    })

    it('read a known_hosts file that starts with [host]:port, not as JSON', () => {
        const text = read('known_hosts').split('\n').filter(l => l.startsWith('[')).join('\n')
        expect(text.startsWith('[ssh.example.test]:2222 ')).toBe(true)
        expect(decode(text).map(i => [i.kind, i.hosts.text])).toEqual([['known', '[ssh.example.test]:2222']])
        expect(inspectSsh('[]').errors[0].message).toMatch(/no keys/)
        expect(inspectSsh('[ {"kty": "OKP"} ]').errors[0].message).toMatch(/Ed25519|OKP/)
    })

    it('read JWKs and JWK sets, flagging private ones', () => {
        const ec = keyToJwk(one('test-key-ecdsa-521.pub').key).jwk
        const rsa = keyToJwk(one('test-key-rsa-2048.pub').key).jwk
        const items = decode(JSON.stringify({ keys: [{ ...ec, kid: 'ec-key' }, { ...rsa, d: 'AQAB' }] }))
        expect(items.map(i => [i.kind, i.key.type, i.private, i.kid])).toEqual([['jwk', 'ecdsa-sha2-nistp521', false, 'ec-key'], ['jwk', 'ssh-rsa', true, null]])
        expect(inspectSsh('{"kty":"oct","k":"c2VjcmV0"}').errors[0].message).toMatch(/symmetric/)
        expect(inspectSsh('{"kty":"OKP","crv":"X25519","x":"AAAA"}').errors[0].message).toMatch(/key agreement/)
        expect(inspectSsh('{"kty":"EC","crv":"P-256","x":"AAAA","y":"AAAA"}').errors[0].message).toMatch(/should be 32 bytes/)
    })

    it('explain which keys have no PEM or JWK form', () => {
        const sk = one('test-key-sk-ed25519.pub').key
        expect(keyToJwk(sk)).toEqual({ jwk: null, reason: expect.stringMatching(/Security key/) })
        expect(() => keyToSpki(sk)).toThrow(/Security key/)
        expect(keyToJwk(one('test-key-dsa.pub').key).reason).toMatch(/DSA/)
        expect(() => keyFromSpki(new Uint8Array(pemDer('test-key-pkcs8-ed25519.pem')))).toThrow()
    })

    it('send PEM private keys and certificates elsewhere', () => {
        const kinds = decode([read('test-key-pkcs8-rsa.pem'), read('test-key-sec1-p-256.pem'), read('test-key-pkcs8-encrypted.pem')].join('\n'))
        expect(kinds.map(i => [i.kind, i.label, i.encrypted])).toEqual([['pemPrivate', 'PRIVATE KEY', false], ['pemPrivate', 'EC PRIVATE KEY', false], ['pemPrivate', 'ENCRYPTED PRIVATE KEY', true]])
        const cert = readFileSync(fileURLToPath(new URL('../certs/chain-leaf.pem', FIXTURES)), 'utf8')
        expect(decode(cert).map(i => i.kind)).toEqual(['x509'])
    })

    it('read Windows (CRLF) files like Unix ones', () => {
        const summary = (items) => items.map(i => [i.kind, i.line, i.comment, b64((i.key ?? i.privateKey.publicKey).blob), i.privateKey?.comment ?? null])
        for (const name of ['authorized_keys', 'known_hosts_hashed', 'test-key-ed25519', 'test-key-ecdsa-384.rfc4716.pub', 'test-key-rsa-2048.pub.pem', 'test-key-ed25519-cert.pub']) {
            const lf = decode(read(name), { fileName: name })
            expect(summary(decode(read(name).replace(/\n/g, '\r\n'), { fileName: name })), name).toEqual(summary(lf))
        }
    })

    it('mix everything in one paste', () => {
        const text = [read('test-key-ed25519.pub'), read('test-key-ecdsa-256.pub.pem'), '', read('test-key-ed25519-encrypted'), read('test-key-ecdsa-384.rfc4716.pub')].join('\n')
        const lineOf = (start) => text.split('\n').findIndex(l => l.startsWith(start)) + 1
        expect(decode(text).map(i => [i.kind, i.line])).toEqual([
            ['key', 1],
            ['pem', lineOf('-----BEGIN PUBLIC KEY')],
            ['privateKey', lineOf('-----BEGIN OPENSSH PRIVATE KEY')],
            ['rfc4716', lineOf('---- BEGIN SSH2 PUBLIC KEY')],
        ])
        expect(lineOf('---- BEGIN SSH2')).toBeGreaterThan(lineOf('-----BEGIN OPENSSH'))
    })
})

describe('malformed input', () => {
    const ed = read('test-key-ed25519.pub').trim()
    const [type, data] = ed.split(' ')
    const blob = Buffer.from(data, 'base64')

    it('says what is wrong with a broken key line', () => {
        expect(errorsOf('ssh-ed25519')).toMatch(/has no key data/)
        expect(errorsOf(`${type} ${data.slice(0, 30)}`)).toMatch(/isn’t complete Base64/)
        expect(errorsOf(`${type} ${data.slice(0, 40)}`)).toMatch(/cut off/)
        expect(errorsOf(`${type} ${data.replace('A', '*')}`)).toMatch(/“\*”, which isn’t a Base64 character/)
        expect(errorsOf(`ssh-rsa ${data}`)).toMatch(/says ssh-rsa, but the key data is a ssh-ed25519 key/)
        expect(errorsOf(`ssh-foo ${data}`)).toMatch(/“ssh-foo” isn’t a key type OpenSSH knows/)
        expect(errorsOf(`ssh-ed448 ${data}`)).toMatch(/Ed448/)
        expect(errorsOf(`rsa-sha2-512 ${data}`)).toMatch(/signature algorithm/)
        expect(errorsOf('hello world, not a key')).toMatch(/isn’t a key type/)
        expect(errorsOf(`${data} alice@laptop`)).toMatch(/without its key type/)
        // On its own, bare key data is still read (the type is inside it)
        expect(decode(data).map(i => [i.kind, i.key.type, i.bare])).toEqual([['key', 'ssh-ed25519', true]])
        expect(errorsOf('1024 65537 1234567890123 old@host')).toMatch(/SSH-1/)
        expect(errorsOf('@marker host ssh-ed25519 AAAA')).toMatch(/Unknown marker/)
        expect(errorsOf(`|1|abc|def ${ed}`)).toMatch(/hashed host name is damaged/)
        expect(errorsOf('{"kty": "RSA"')).toMatch(/doesn’t parse/)
        expect(errorsOf('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA')).toMatch(/no END line/)
        expect(errorsOf('-----END PUBLIC KEY-----')).toMatch(/without its BEGIN line/)
    })

    it('rejects blobs with wrong lengths, extra bytes or bad values', () => {
        const withLength = (length) => {
            const copy = Buffer.from(blob)
            copy.writeUInt32BE(length, 4 + 11) // the public key's length field
            return new Uint8Array(copy)
        }
        expect(() => parsePublicKeyBlob(withLength(0xffffffff))).toThrow(/should be 4,294,967,295 bytes long/)
        expect(() => parsePublicKeyBlob(withLength(31))).toThrow(SshFormatError)
        expect(() => parsePublicKeyBlob(new Uint8Array(Buffer.concat([blob, Buffer.from([0])])))).toThrow(/1 unexpected byte at the end/)
        expect(() => parsePublicKeyBlob(new Uint8Array(blob.subarray(0, 10)))).toThrow(/cut off/)
        expect(() => parsePublicKeyBlob(new Uint8Array(0))).toThrow(/cut off/)
        const ec = Buffer.from(read('test-key-ecdsa-256.pub').split(' ')[1], 'base64')
        const offCurve = Buffer.from(ec)
        offCurve[offCurve.length - 1] ^= 0x01
        expect(() => parsePublicKeyBlob(new Uint8Array(offCurve))).toThrow(/isn’t on the P-256 curve/)
        const compressed = new SshWriter().string('ecdsa-sha2-nistp256').string('nistp256').string(new Uint8Array(33).fill(2)).bytes()
        expect(() => parsePublicKeyBlob(compressed)).toThrow(/uncompressed/)
        const wrongCurve = new SshWriter().string('ecdsa-sha2-nistp256').string('nistp384').string(ec.subarray(39)).bytes()
        expect(() => parsePublicKeyBlob(wrongCurve)).toThrow(/its curve is “nistp384”/)
        expect(() => parsePublicKeyBlob(new SshWriter().string('ssh-ed25519').string(new Uint8Array(31)).bytes())).toThrow(/32 bytes, this one 31/)
        expect(() => parsePublicKeyBlob(new SshWriter().string('ssh-rsa').string(Uint8Array.of(0x81)).string(Uint8Array.of(1)).bytes())).toThrow(/negative/)
        expect(() => parsePublicKeyBlob(new SshWriter().string('ssh-rsa').mpint(Uint8Array.of(3)).mpint(new Uint8Array(2049).fill(0xff)).bytes())).toThrow(/16384 bits/)
        const tooManyPrincipals = new SshWriter()
        for (let i = 0; i <= 256; i++) tooManyPrincipals.string(`p${i}`)
        const cert = new SshWriter().string('ssh-ed25519-cert-v01@openssh.com').string(new Uint8Array(32)).string(new Uint8Array(32))
            .u64(0n).u32(1).string('id').string(tooManyPrincipals.bytes()).bytes()
        expect(() => parsePublicKeyBlob(cert)).toThrow(/more than 256 principals/)
        const badType = new SshWriter().string('ssh-ed25519-cert-v01@openssh.com').string(new Uint8Array(32)).string(new Uint8Array(32)).u64(0n).u32(3).bytes()
        expect(() => parsePublicKeyBlob(badType)).toThrow(/Unknown certificate type 3/)
    })

    it('warns about weak and obsolete keys', () => {
        expect(one('test-key-dsa.pub').key.warnings[0].text).toMatch(/DSA keys are obsolete/)
        const small = new SshWriter().string('ssh-rsa').mpint(Uint8Array.of(1, 0, 1)).mpint(new Uint8Array(96).fill(0xc5)).bytes()
        expect(parsePublicKeyBlob(small).warnings[0]).toEqual({ tone: 'danger', text: 'OpenSSH refuses RSA keys shorter than 1024 bits, and this one has 768.' })
    })

    it('never throws anything but SshFormatError on mutated keys and certificates', () => {
        const random = prng(20261205)
        const samples = ['test-key-ed25519.pub', 'test-key-rsa-2048.pub', 'test-key-ecdsa-521.pub', 'test-key-sk-ecdsa.pub', 'test-key-ed25519-cert.pub', 'test-key-rsa-3072-cert.pub']
            .map(name => Buffer.from(read(name).split(' ')[1], 'base64'))
        const started = performance.now()
        let rejected = 0
        for (let round = 0; round < 3000; round++) {
            const base = samples[round % samples.length]
            const copy = Buffer.from(base)
            const flips = 1 + Math.floor(random() * 4)
            for (let f = 0; f < flips; f++) copy[Math.floor(random() * copy.length)] = Math.floor(random() * 256)
            const cut = random() < 0.3 ? Math.floor(random() * copy.length) : copy.length
            try {
                parsePublicKeyBlob(new Uint8Array(copy.subarray(0, cut)))
            } catch (error) {
                expect(error).toBeInstanceOf(SshFormatError)
                rejected++
            }
        }
        expect(rejected).toBeGreaterThan(1000)
        expect(performance.now() - started).toBeLessThan(10_000)
    })

    it('never throws on mutated private keys', () => {
        const random = prng(7)
        const body = pemDer('test-key-ecdsa-256')
        for (let round = 0; round < 1500; round++) {
            const copy = Buffer.from(body)
            copy[Math.floor(random() * copy.length)] = Math.floor(random() * 256)
            try {
                const result = describeOpenSshPrivateKey(new Uint8Array(copy.subarray(0, random() < 0.2 ? Math.floor(random() * copy.length) : copy.length)))
                expect(typeof result.cipher).toBe('string')
            } catch (error) {
                expect(error).toBeInstanceOf(SshFormatError)
            }
        }
    })

    it('handles big and binary garbage quickly', () => {
        const random = prng(99)
        const noise = Array.from({ length: 200_000 }, () => String.fromCharCode(Math.floor(random() * 256))).join('')
        let started = performance.now()
        const result = inspectSsh(noise)
        expect(result.items.every(i => i.kind)).toBe(true)
        expect(performance.now() - started).toBeLessThan(5000)
        started = performance.now()
        expect(inspectSsh(`ssh-rsa ${'A'.repeat(1_000_000)}`).errors[0].message).toMatch(/cut off|Base64|damaged/)
        expect(inspectSsh('x'.repeat(4 * 1024 * 1024 + 1)).errors[0].message).toMatch(/too long/)
        expect(performance.now() - started).toBeLessThan(5000)
    })

    it('stops at the item limit', () => {
        const many = Array(10_050).fill(ed).join('\n')
        const result = inspectSsh(many)
        expect(result.items).toHaveLength(10_000)
        expect(result.notices[0]).toMatch(/first 10,000 entries/)
    })
})

// Optional cross-check with the ssh-keygen on this machine (skipped when there is none)
function findSshKeygen() {
    const candidates = [process.env.SSH_KEYGEN, process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/ssh-keygen.exe' : null, 'ssh-keygen'].filter(Boolean)
    for (const bin of candidates) {
        const result = spawnSync(bin, ['-?'], { encoding: 'utf8' })
        if (!result.error && /usage: ssh-keygen/.test(`${result.stdout}${result.stderr}`)) return bin
    }
    return null
}
const SSH_KEYGEN = findSshKeygen()

describe.skipIf(!SSH_KEYGEN)('against this machine’s ssh-keygen', () => {
    // Relative names with cwd: some ssh-keygen builds mangle quotes in absolute paths
    const keygen = (...args) => spawnSync(SSH_KEYGEN, args, { encoding: 'utf8', cwd: fileURLToPath(FIXTURES), env: { ...process.env, TZ: 'UTC' } })

    // OpenSSH 10 dropped DSA, so newer versions can't read those files; the output
    // recorded above still covers them
    const readsDsa = Boolean(SSH_KEYGEN) && keygen('-lf', 'test-key-dsa.pub').status === 0
    for (const name of Object.keys(KEYGEN_LV)) {
        it.skipIf(!readsDsa && /-dsa\b/.test(name))(`prints the same fingerprint and randomart for ${name}`, () => {
            const result = keygen('-lvf', name)
            expect(result.status, result.stderr).toBe(0)
            expect(lv(one(name))).toBe(result.stdout.trim())
        })
    }

    it('finds the same known_hosts entries', async () => {
        const items = decode(read('known_hosts_hashed'), { fileName: 'known_hosts' })
        for (const host of ['git.example.test', '192.0.2.10', '[ssh.example.test]:2222', 'a.wild.example.test', 'revoked.example.test', 'mixed.case.example.test', 'nothing.test']) {
            const theirs = [...keygen('-F', host, '-f', 'known_hosts_hashed').stdout.matchAll(/found: line (\d+)/g)].map(m => Number(m[1])).sort((a, b) => a - b)
            const { matches } = await findKnownHostMatches(items, host)
            const ours = [...matches].filter(([, how]) => how === 'match').map(([i]) => items[i].line).sort((a, b) => a - b)
            expect(ours, host).toEqual(theirs)
        }
    })
})
