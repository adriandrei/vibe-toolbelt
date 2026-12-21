import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDownload, useTheme } from './helpers.js';

// SSH Key Inspector & Generator. Expected values come from ssh-keygen's own
// output, saved next to the fixtures by tests/fixtures/ssh/generate.sh, and
// from Node's crypto with the small SSH wire-format reader below: never from
// the page's code.

const FIXTURES = new URL('./fixtures/ssh/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, FIXTURES), 'utf8').replace(/\r\n/g, '\n');

// The browser clock and time zone are pinned, so validity badges and local times are deterministic
const NOW = new Date('2026-12-05T12:00:00Z');
const TIME_ZONE = 'Asia/Kolkata'; // UTC+5:30, no daylight saving
test.use({ timezoneId: TIME_ZONE, locale: 'en-US' });

const inspectInput = (page) => page.getByLabel('SSH key, certificate, authorized_keys or known_hosts', { exact: true });
const convertInput = (page) => page.getByLabel('Key to convert', { exact: true });
const cards = (page) => page.locator('main section.ssh-card');
const card = (page, title) => cards(page).filter({ has: page.getByRole('heading', { level: 2, name: title, exact: true }) });
const mode = (page, name) => page.getByRole('group', { name: 'Mode' }).getByRole('button', { name, exact: true });
const output = (scope, name) => scope.getByRole('group', { name, exact: true });
const outputText = async (scope, name) => (await output(scope, name).locator('pre').innerText()).trim();
// Outputs follow the input after a short debounce: wait for the expected text
const expectOutput = (scope, name, expected) => expect.poll(() => outputText(scope, name)).toBe(expected);
const randomart = (scope) => scope.getByRole('img', { name: /^Randomart of SHA256:/ }).innerText();
const localText = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: TIME_ZONE, dateStyle: 'medium', timeStyle: 'medium' });

// `ssh-keygen -lv` output: the fingerprint line, then the randomart
function keygenLv(name) {
    const [line, ...art] = read(`expected/${name}.lv.txt`).trimEnd().split('\n');
    return { line, art: art.join('\n') };
}

// ---- SSH wire format, independently of the page ----

function sshStrings(bytes) {
    const out = [];
    let p = 0;
    while (p < bytes.length) {
        const n = bytes.readUInt32BE(p);
        out.push(bytes.subarray(p + 4, p + 4 + n));
        p += 4 + n;
    }
    return out;
}
const blobOf = (line) => Buffer.from(line.trim().split(/\s+/)[1], 'base64');
const sha256Of = (blob) => `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
const md5Of = (blob) => `MD5:${createHash('md5').update(blob).digest('hex').match(/../g).join(':')}`;
const unsigned = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    return b.subarray(i);
};
const b64u = (b) => Buffer.from(b).toString('base64url');
const CURVES = { nistp256: ['P-256', 32], nistp384: ['P-384', 48], nistp521: ['P-521', 66] };

// An OpenSSH public key line as a Node KeyObject
function nodePublicKey(line) {
    const [type, ...f] = sshStrings(blobOf(line));
    switch (type.toString()) {
        case 'ssh-ed25519':
            return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u(f[0]) }, format: 'jwk' });
        case 'ssh-rsa':
            return createPublicKey({ key: { kty: 'RSA', e: b64u(unsigned(f[0])), n: b64u(unsigned(f[1])) }, format: 'jwk' });
        default: {
            const [crv, size] = CURVES[f[0].toString()];
            return createPublicKey({ key: { kty: 'EC', crv, x: b64u(f[1].subarray(1, 1 + size)), y: b64u(f[1].subarray(1 + size)) }, format: 'jwk' });
        }
    }
}

// Reads uint32s and strings from a buffer, in order
function reader(buffer, start = 0) {
    let p = start;
    return {
        u32() {
            const value = buffer.readUInt32BE(p);
            p += 4;
            return value;
        },
        string() {
            const n = buffer.readUInt32BE(p);
            const value = buffer.subarray(p + 4, p + 4 + n);
            p += 4 + n;
            return value;
        },
    };
}

// The outer fields of a "BEGIN OPENSSH PRIVATE KEY" file
function opensshFile(pem) {
    const bytes = Buffer.from(pem.split('\n').filter((l) => l && !l.startsWith('-----')).join(''), 'base64');
    expect(bytes.subarray(0, 15).toString('latin1')).toBe('openssh-key-v1\0');
    const r = reader(bytes, 15);
    const cipher = r.string().toString();
    const kdf = r.string().toString();
    const options = r.string();
    const count = r.u32();
    const publicBlob = r.string();
    const section = r.string();
    // bcrypt options: string salt, uint32 rounds
    const bcrypt = kdf === 'bcrypt' ? { saltLength: options.readUInt32BE(0), rounds: options.readUInt32BE(options.length - 4) } : null;
    return { cipher, kdf, bcrypt, count, publicBlob, section };
}

// An unencrypted OpenSSH private key file as a Node KeyObject (plus its type and comment)
function nodePrivateKey(pem) {
    const { cipher, section } = opensshFile(pem);
    expect(cipher).toBe('none');
    const r = reader(section);
    expect(r.u32()).toBe(r.u32()); // the two check numbers
    const type = r.string().toString();
    switch (type) {
        case 'ssh-ed25519': {
            const pk = r.string();
            const secret = r.string(); // seed ‖ public key
            expect(secret.subarray(32).equals(pk)).toBe(true);
            return { type, comment: r.string().toString(), key: createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u(pk), d: b64u(secret.subarray(0, 32)) }, format: 'jwk' }) };
        }
        case 'ssh-rsa': {
            const [n, e, d, iqmp, p, q] = Array.from({ length: 6 }, () => unsigned(r.string()));
            const big = (b) => BigInt(`0x${b.toString('hex')}`);
            const fromBig = (value) => {
                const hex = value.toString(16);
                return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex').toString('base64url');
            };
            const jwk = { kty: 'RSA', n: b64u(n), e: b64u(e), d: b64u(d), p: b64u(p), q: b64u(q), dp: fromBig(big(d) % (big(p) - 1n)), dq: fromBig(big(d) % (big(q) - 1n)), qi: b64u(iqmp) };
            return { type, comment: r.string().toString(), key: createPrivateKey({ key: jwk, format: 'jwk' }) };
        }
        default: {
            const [crv, size] = CURVES[r.string().toString()];
            const point = r.string();
            const raw = unsigned(r.string());
            const d = Buffer.alloc(size);
            raw.copy(d, size - raw.length);
            const jwk = { kty: 'EC', crv, x: b64u(point.subarray(1, 1 + size)), y: b64u(point.subarray(1 + size)), d: b64u(d) };
            return { type, comment: r.string().toString(), key: createPrivateKey({ key: jwk, format: 'jwk' }) };
        }
    }
}

const pairMatches = (privateKey, publicKey) => {
    const message = Buffer.from('signed by the SSH key test');
    const algorithm = privateKey.asymmetricKeyType === 'ed25519' ? null : 'sha256';
    return verify(algorithm, message, publicKey, sign(algorithm, message, privateKey));
};
const sameKey = (a, b) => a.export({ type: 'spki', format: 'der' }).equals(b.export({ type: 'spki', format: 'der' }));

// Whole calendar days between two instants in TIME_ZONE (what the badges count)
function zoneDays(from, to) {
    const day = (date) => {
        const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date).split('-').map(Number);
        return Date.UTC(y, m - 1, d);
    };
    return Math.round((day(to) - day(from)) / 86_400_000);
}

// The ssh-keygen on this machine, for the optional round trips (null when there is none)
function findSshKeygen() {
    const candidates = [process.env.SSH_KEYGEN, process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/ssh-keygen.exe' : null, 'ssh-keygen'].filter(Boolean);
    for (const bin of candidates) {
        const result = spawnSync(bin, ['-?'], { encoding: 'utf8' });
        if (!result.error && /usage: ssh-keygen/.test(`${result.stdout}${result.stderr}`)) return bin;
    }
    return null;
}
const SSH_KEYGEN = findSshKeygen();
function keygenPublicLine(privatePem, passphrase = '') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-spec-'));
    try {
        fs.writeFileSync(path.join(dir, 'key'), privatePem, { mode: 0o600 });
        // Relative name with cwd: some ssh-keygen builds mangle quotes in absolute paths
        return spawnSync(SSH_KEYGEN, ['-y', '-P', passphrase, '-f', 'key'], { encoding: 'utf8', cwd: dir }).stdout.trim();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function download(page, buttonName) {
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: buttonName, exact: true }).click()]);
    return { name: file.suggestedFilename(), text: (await readDownload(file)).toString('utf8') };
}

test.describe('SSH Key Inspector & Generator', () => {
    test.beforeEach(async ({ page }) => {
        await page.clock.setFixedTime(NOW);
        await page.goto('/ssh-keys');
        await expect(page.locator('main h1')).toHaveText('SSH Key Inspector & Generator');
    });

    test('fingerprints keys exactly as ssh-keygen -l and -lv print them', async ({ page }) => {
        for (const name of ['test-key-ed25519.pub', 'test-key-rsa-3072.pub', 'test-key-rsa-2048.pub', 'test-key-ecdsa-521.pub', 'test-key-sk-ecdsa.pub', 'test-key-dsa.pub']) {
            await inspectInput(page).fill(read(name));
            await expect(cards(page)).toHaveCount(1);
            const box = cards(page).first();
            const blob = blobOf(read(name));
            const { line, art } = keygenLv(name);
            // Node agrees with ssh-keygen about the fingerprint
            expect(line.split(' ')[1]).toBe(sha256Of(blob));
            await expect(box).toContainText(line);
            await expect(box).toContainText(sha256Of(blob));
            await expect(box).toContainText(md5Of(blob));
            await expect(box).toContainText(read(`expected/${name}.md5.txt`).split(' ')[1]);
            expect(await randomart(box), name).toBe(art);
        }
        await expect(cards(page).first()).toContainText('DSA keys are obsolete');
    });

    test('reads authorized_keys: one card per key, with its options', async ({ page }) => {
        await inspectInput(page).fill(read('authorized_keys'));
        await expect(page.locator('main')).toContainText('Found 7 authorized_keys entries.');
        // Each card's ssh-keygen -l line is the one ssh-keygen -lf printed for the file
        const lines = read('expected/authorized_keys.lf.txt').trimEnd().split('\n');
        await expect(cards(page)).toHaveCount(lines.length);
        for (const [i, line] of lines.entries()) await expect(cards(page).nth(i)).toContainText(line);

        const ci = card(page, 'ci deploy key');
        for (const text of ['from="192.0.2.0/24,!192.0.2.66"', 'Only from these hosts or addresses', 'command="echo \\"hello world\\""', 'Forced command', 'no-pty', 'No terminal (PTY)', 'No port forwarding']) {
            await expect(ci).toContainText(text);
        }
        const expired = card(page, 'expired key');
        await expect(expired.locator('.ssh-badges')).toContainText('Expired');
        await expect(expired).toContainText('2020-01-01 00:00:00 UTC');
        await expect(expired).toContainText('environment="GIT_AUTHOR=ci"');
        // expiry-time="20300101" has no Z: the server's local time (the browser's zone here)
        const days = Math.round((Date.parse('2029-12-31T18:30:00Z') - NOW.getTime()) / 86_400_000);
        await expect(card(page, 'RSA key').locator('.ssh-badges')).toContainText(`Expires in ${days.toLocaleString('en-US')} days`);
        await expect(card(page, 'RSA key')).toContainText('2030-01-01 00:00:00, in the server’s time zone');
        await expect(card(page, 'users CA')).toContainText('Trusts certificates signed by this key');
        await expect(card(page, 'security key')).toContainText('The security key doesn’t need a touch');
        await expect(card(page, 'security key')).toContainText('sk-ssh-ed25519@openssh.com');
        const rejected = card(page, 'not accepted by sshd');
        await expect(rejected.getByRole('alert')).toContainText('“unknown-option” isn’t an option sshd knows');
        await expect(rejected.locator('.ssh-badges')).toContainText('Ignored by sshd');
    });

    test('checks host names against hashed known_hosts (HMAC-SHA1)', async ({ page }) => {
        const text = read('known_hosts_hashed');
        await inspectInput(page).fill(text);
        await expect(page.locator('main')).toContainText('Found 7 known_hosts entries.');
        // Node's HMAC-SHA1 finds the hashed line for each name; ssh-keygen -F found the rest
        const lines = text.split('\n');
        const hashedMatch = (name) => lines.flatMap((line, i) => {
            const [, , salt, hash] = line.split(' ')[0].split('|');
            return line.startsWith('|1|') && createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash ? [i + 1] : [];
        });
        expect(hashedMatch('git.example.test')).toEqual([2]);
        expect(hashedMatch('[ssh.example.test]:2222')).toEqual([4]);
        const keygenF = read('expected/known_hosts_hashed.F.txt');
        expect(keygenF).toContain('# Host git.example.test found: line 2 \n');
        expect(keygenF).toContain('# Host git.example.test found: line 6 CA\n');

        const host = page.getByLabel('Check a host name', { exact: true });
        const port = page.getByLabel('Port', { exact: true });
        const result = page.locator('main .ssh-hostcheck-result');
        await host.fill('git.example.test');
        await expect(result).toHaveText('git.example.test matches 2 entries: line 2, line 6 (@cert-authority)');
        await expect(page.locator('main .badge', { hasText: 'Matches git.example.test' })).toHaveCount(2);
        await host.fill('SSH.Example.Test');
        await port.fill('2222');
        await expect(result).toHaveText('[ssh.example.test]:2222 matches 1 entry: line 4');
        await port.fill('22');
        await host.fill('bad.wild.example.test');
        await expect(result).toContainText('bad.wild.example.test matches 1 entry: line 6 (@cert-authority)');
        await expect(result).toContainText('Excluded by a !pattern on line 5.');
        await host.fill('nothing.test');
        await expect(result).toHaveText('No entry matches nothing.test.');
        await expect(page.locator('main .badge', { hasText: /^Matches/ })).toHaveCount(0);
    });

    test('shows certificates like ssh-keygen -L, with validity and the CA signature', async ({ page }) => {
        const L = read('expected/test-key-ed25519-cert.pub.L.txt');
        const caFingerprint = /Signing CA: ED25519 (SHA256:\S+)/.exec(L)[1];
        await inspectInput(page).fill(read('test-key-ed25519-cert.pub'));
        const user = card(page, 'test-user@example.test');
        await expect(user).toContainText('User certificate');
        await expect(user).toContainText('Valid: signed by this CA');
        await expect(user).toContainText(caFingerprint);
        for (const text of ['42', 'alice', 'bob', 'force-command /usr/bin/true', 'source-address 192.0.2.0/24,2001:db8::/32', 'permit-pty', 'permit-user-rc', '2025-01-01 00:00:00 UTC', '2035-01-01 00:00:00 UTC', localText(Date.UTC(2025, 0, 1)), localText(Date.UTC(2035, 0, 1))]) {
            await expect(user).toContainText(text);
        }
        await expect(user.locator('.ssh-badges')).toContainText(`Valid · expires in ${zoneDays(NOW, new Date(Date.UTC(2035, 0, 1))).toLocaleString('en-US')} days`);
        const { line, art } = keygenLv('test-key-ed25519-cert.pub');
        await expect(user).toContainText(line);
        expect(await randomart(user)).toBe(art);

        await inspectInput(page).fill(read('test-key-rsa-3072-cert.pub'));
        const expired = card(page, 'expired-cert');
        await expect(expired.locator('.ssh-badges')).toContainText(`Expired ${zoneDays(new Date(Date.UTC(2021, 0, 1)), NOW).toLocaleString('en-US')} days ago`);
        await expect(expired).toContainText('18446744073709551615');
        await expect(expired).toContainText('Valid: signed by this CA'); // an ECDSA P-384 CA

        await inspectInput(page).fill(read('test-key-ecdsa-256-cert.pub'));
        const host = card(page, 'host.example.test');
        await expect(host).toContainText('Host certificate');
        await expect(host.locator('.ssh-badges')).toContainText('Valid forever');
        await expect(host).toContainText('rsa-sha2-512');
        await expect(host).toContainText('Valid: signed by this CA');

        // Before its start date
        await page.clock.setFixedTime(new Date('2024-12-01T00:00:00Z'));
        await inspectInput(page).fill('');
        await inspectInput(page).fill(read('test-key-ed25519-cert.pub'));
        await expect(user.locator('.ssh-badges')).toContainText(`Not yet valid · starts in ${zoneDays(new Date('2024-12-01T00:00:00Z'), new Date(Date.UTC(2025, 0, 1)))} days`);
    });

    test('describes OpenSSH private keys and never shows them', async ({ page }) => {
        const pem = read('test-key-ed25519');
        await inspectInput(page).fill(pem);
        const box = card(page, 'test-ed25519@example.test');
        await expect(box.getByRole('status').filter({ hasText: 'This is a secret key' })).toBeVisible();
        await expect(box.locator('.ssh-badges')).toContainText('No passphrase');
        await expect(box).toContainText(read('expected/test-key-ed25519.lf.txt').trim());
        // The secret never appears outside the input field: not the seed in any encoding, and no
        // piece of the file except those that are just its public key (which is shown on purpose)
        const shown = (await page.locator('main section.card').filter({ hasNot: page.locator('textarea') }).allInnerTexts()).join('\n');
        const seed = nodePrivateKey(pem).key.export({ format: 'jwk' }).d;
        const seedBytes = Buffer.from(seed, 'base64url');
        for (const encoded of [seed, seedBytes.toString('base64').slice(0, 40), seedBytes.toString('hex'), seedBytes.toString('hex').match(/../g).join(':')]) expect(shown).not.toContain(encoded);
        const body = pem.split('-----')[2].replace(/\s+/g, '');
        const publicBase64 = read('test-key-ed25519.pub').split(' ')[1];
        let checked = 0;
        for (let i = 0; i + 24 <= body.length; i += 24) {
            const chunk = body.slice(i, i + 24);
            if (publicBase64.includes(chunk)) continue;
            expect(shown).not.toContain(chunk);
            checked++;
        }
        expect(checked).toBeGreaterThan(5);
        // Its public half can still be copied and converted
        await expect(output(box, 'OpenSSH public key').locator('pre')).toHaveText(`${read('test-key-ed25519.pub').trim()}\n`);

        await inspectInput(page).fill(read('test-key-ed25519-encrypted'));
        const encrypted = card(page, 'Ed25519 private key');
        await expect(encrypted.locator('.ssh-badges')).toContainText('Passphrase protected');
        await expect(encrypted).toContainText('Passphrase: AES-256-CTR, key from bcrypt with 24 rounds');
        await expect(encrypted).toContainText('Encrypted along with the key');
        await expect(encrypted).toContainText(read('expected/test-key-ed25519-encrypted.lf.txt').trim());
        await encrypted.getByRole('button', { name: 'Clear input' }).click();
        await expect(inspectInput(page)).toHaveValue('');
        await expect(cards(page)).toHaveCount(0);

        // A PEM private key goes to Convert, not shown here
        await inspectInput(page).fill(read('test-key-pkcs8-p-256.pem'));
        const pemCard = card(page, 'PRIVATE KEY');
        await expect(pemCard).toContainText('A PEM private key, not an OpenSSH one');
        await expect(pemCard.getByRole('link', { name: 'Certificate & Key Inspector' })).toHaveAttribute('href', '/certificate');
        await pemCard.getByRole('button', { name: 'Convert to OpenSSH' }).click();
        await expect(mode(page, 'Convert')).toHaveAttribute('aria-pressed', 'true');
        await expect(convertInput(page)).toHaveValue(read('test-key-pkcs8-p-256.pem').trim());
    });

    test('generates an Ed25519 key pair whose halves belong together', async ({ page }) => {
        await mode(page, 'Generate').click();
        await expect(page.getByRole('group', { name: 'Key type' }).getByRole('button', { name: 'Ed25519' })).toHaveAttribute('aria-pressed', 'true');
        await page.getByLabel('Comment', { exact: true }).fill('playwright@example.test');
        await page.getByRole('button', { name: 'Generate key pair' }).click();
        const result = card(page, 'playwright@example.test');
        await expect(result).toContainText('New key pair');
        const line = await outputText(result, 'Public key');
        expect(line).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI\S+ playwright@example\.test$/);
        await expect(result).toContainText(sha256Of(blobOf(line)));
        await expect(result).toContainText(md5Of(blobOf(line)));

        // The private key is hidden until asked for
        const privateBox = output(result, 'Private key (OpenSSH)');
        await expect(privateBox.locator('pre')).toHaveCount(0);
        await expect(privateBox).toContainText('Hidden');
        await privateBox.getByRole('button', { name: 'Show' }).click();
        await expect(privateBox.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-pressed', 'true');
        const privatePem = await privateBox.locator('pre').innerText();
        const parsed = nodePrivateKey(privatePem);
        expect(parsed).toMatchObject({ type: 'ssh-ed25519', comment: 'playwright@example.test' });
        const publicKey = nodePublicKey(line);
        expect(sameKey(createPublicKey(parsed.key), publicKey)).toBe(true);
        expect(pairMatches(parsed.key, publicKey)).toBe(true);
        if (SSH_KEYGEN) expect(keygenPublicLine(privatePem)).toBe(line);

        // Downloads use ssh-keygen's file names
        expect(await download(page, 'Download id_ed25519.pub')).toEqual({ name: 'id_ed25519.pub', text: `${line}\n` });
        expect(await download(page, 'Download id_ed25519')).toEqual({ name: 'id_ed25519', text: privatePem.endsWith('\n') ? privatePem : `${privatePem}\n` });

        // PEM and JWK forms hold the same key
        await result.getByText('PEM and JWK', { exact: true }).click();
        const spki = await outputText(result, 'Public key · PEM (SubjectPublicKeyInfo)');
        expect(sameKey(createPublicKey(spki), publicKey)).toBe(true);
        const pkcs8Box = output(result, 'Private key · PEM (PKCS#8)');
        await pkcs8Box.getByRole('button', { name: 'Show' }).click();
        expect(pairMatches(createPrivateKey(await pkcs8Box.locator('pre').innerText()), publicKey)).toBe(true);
        const jwk = JSON.parse(await outputText(result, 'Public key · JWK'));
        expect(sameKey(createPublicKey({ key: jwk, format: 'jwk' }), publicKey)).toBe(true);
        await expect(page.getByText('The keys exist only in this tab')).toBeVisible();
    });

    test('generates an RSA key pair whose halves belong together', async ({ page }) => {
        await mode(page, 'Generate').click();
        await page.getByRole('group', { name: 'Key type' }).getByRole('button', { name: 'RSA' }).click();
        await page.getByRole('group', { name: 'Key size' }).getByRole('button', { name: '2048-bit' }).click();
        await page.getByLabel('Comment', { exact: true }).fill('rsa@example.test');
        await page.getByRole('button', { name: 'Generate key pair' }).click();
        const result = card(page, 'rsa@example.test');
        await expect(result.locator('.ssh-badges')).toContainText('2048-bit', { timeout: 20000 });
        const line = await outputText(result, 'Public key');
        expect(line).toMatch(/^ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ\S+ rsa@example\.test$/);
        const publicKey = nodePublicKey(line);
        expect(publicKey.asymmetricKeyDetails).toMatchObject({ modulusLength: 2048, publicExponent: 65537n });
        const privateBox = output(result, 'Private key (OpenSSH)');
        await privateBox.getByRole('button', { name: 'Show' }).click();
        const privatePem = await privateBox.locator('pre').innerText();
        const parsed = nodePrivateKey(privatePem);
        expect(parsed).toMatchObject({ type: 'ssh-rsa', comment: 'rsa@example.test' });
        expect(sameKey(createPublicKey(parsed.key), publicKey)).toBe(true);
        expect(pairMatches(parsed.key, publicKey)).toBe(true);
        if (SSH_KEYGEN) expect(keygenPublicLine(privatePem)).toBe(line);
        // The choice of type and size is remembered (not the comment)
        await page.reload();
        await expect(page.getByRole('group', { name: 'Key size' }).getByRole('button', { name: '2048-bit' })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByLabel('Comment', { exact: true })).toHaveValue('');
    });

    test('explains a browser without Ed25519 and makes ECDSA keys instead', async ({ page }) => {
        // WebCrypto without Ed25519, like older browsers
        await page.addInitScript(() => {
            const generate = crypto.subtle.generateKey.bind(crypto.subtle);
            crypto.subtle.generateKey = (algorithm, ...rest) => ((algorithm?.name ?? algorithm) === 'Ed25519'
                ? Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
                : generate(algorithm, ...rest));
        });
        await page.goto('/ssh-keys');
        await mode(page, 'Generate').click();
        await expect(page.locator('main').getByRole('status').filter({ hasText: 'This browser can’t make Ed25519 keys' })).toContainText('ssh-keygen -t ed25519');
        const types = page.getByRole('group', { name: 'Key type' });
        await expect(types.getByRole('button', { name: 'Ed25519' })).toBeDisabled();
        await expect(types.getByRole('button', { name: 'ECDSA' })).toHaveAttribute('aria-pressed', 'true');
        await page.getByRole('group', { name: 'Curve' }).getByRole('button', { name: 'P-384' }).click();
        await page.getByRole('button', { name: 'Generate key pair' }).click();
        const result = cards(page).filter({ hasText: 'New key pair' });
        await expect(result.locator('.ssh-badges')).toContainText('384-bit');
        const line = await outputText(result, 'Public key');
        expect(line).toMatch(/^ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQ\S+$/);
        const privateBox = output(result, 'Private key (OpenSSH)');
        await privateBox.getByRole('button', { name: 'Show' }).click();
        const parsed = nodePrivateKey(await privateBox.locator('pre').innerText());
        expect(parsed).toMatchObject({ type: 'ecdsa-sha2-nistp384', comment: '' });
        expect(pairMatches(parsed.key, nodePublicKey(line))).toBe(true);
        expect(await download(page, 'Download id_ecdsa.pub')).toEqual({ name: 'id_ecdsa.pub', text: `${line}\n` });
    });

    test('protects a generated key with a passphrase', async ({ page }) => {
        await mode(page, 'Generate').click();
        await page.getByLabel('Passphrase (optional)', { exact: true }).fill('test-passphrase');
        await page.getByLabel('Repeat the passphrase', { exact: true }).fill('test-passphrasx');
        await expect(page.locator('main')).toContainText('The passphrases don’t match.');
        await expect(page.getByRole('button', { name: 'Generate key pair' })).toBeDisabled();
        await page.getByLabel('Repeat the passphrase', { exact: true }).fill('test-passphrase');
        await page.getByRole('button', { name: 'Generate key pair' }).click();
        const result = cards(page).filter({ hasText: 'New key pair' });
        await expect(result.locator('.ssh-badges')).toContainText('Passphrase protected · 24 rounds');
        const line = await outputText(result, 'Public key');
        const { text: privatePem } = await download(page, 'Download id_ed25519');
        // The file says aes256-ctr and bcrypt with 24 rounds and a 16-byte salt, as ssh-keygen writes it
        const file = opensshFile(privatePem);
        expect(file).toMatchObject({ cipher: 'aes256-ctr', kdf: 'bcrypt', bcrypt: { saltLength: 16, rounds: 24 }, count: 1 });
        expect(file.publicBlob.equals(blobOf(line))).toBe(true);
        expect(file.section.length % 16).toBe(0);
        if (SSH_KEYGEN) {
            expect(keygenPublicLine(privatePem, 'test-passphrase')).toBe(line);
            expect(keygenPublicLine(privatePem, 'wrong passphrase')).toBe('');
        }
        await result.getByText('PEM and JWK', { exact: true }).click();
        await expect(result).toContainText('the PEM and JWK private keys below aren’t encrypted');
    });

    test('converts public keys between OpenSSH, PEM, JWK and RFC 4716', async ({ page }) => {
        await mode(page, 'Convert').click();
        await convertInput(page).fill(read('test-key-ecdsa-256.pub'));
        const box = page.getByRole('region', { name: 'Converted public key' });
        // ssh-keygen -e -m PKCS8 wrote the fixture PEM: the same bytes
        await expectOutput(box, 'PEM (SubjectPublicKeyInfo)', read('test-key-ecdsa-256.pub.pem').trim());
        const jwk = JSON.parse(await outputText(box, 'JWK'));
        expect(sameKey(createPublicKey({ key: jwk, format: 'jwk' }), createPublicKey(read('test-key-ecdsa-256.pub.pem')))).toBe(true);
        await expectOutput(box, 'OpenSSH', read('test-key-ecdsa-256.pub').trim());
        expect(await outputText(box, 'RFC 4716 (SSH2)')).toContain('---- BEGIN SSH2 PUBLIC KEY ----\nComment: "test-ecdsa-256"\nAAAAE2VjZHNh');
        await page.getByLabel('Comment', { exact: true }).fill('renamed');
        await expectOutput(box, 'OpenSSH', `${read('test-key-ecdsa-256.pub').split(' ').slice(0, 2).join(' ')} renamed`);
        await page.getByLabel('Comment', { exact: true }).fill('');

        await convertInput(page).fill(read('test-key-rsa-2048.pub'));
        await expectOutput(box, 'PEM (PKCS#1)', read('test-key-rsa-2048.pkcs1.pem').trim());
        await expectOutput(box, 'PEM (SubjectPublicKeyInfo)', read('test-key-rsa-2048.pub.pem').trim());

        // PEM and RFC 4716 to OpenSSH, as ssh-keygen -i reads them
        await convertInput(page).fill(read('test-key-rsa-2048.pub.pem'));
        await expectOutput(box, 'OpenSSH', read('expected/test-key-rsa-2048.pub.pem.i.txt').trim());
        await convertInput(page).fill(read('test-key-ecdsa-384.rfc4716.pub'));
        await expectOutput(box, 'OpenSSH', `${read('expected/test-key-ecdsa-384.rfc4716.pub.i.txt').trim()} 384-bit ECDSA test key`);
        // A JWK made by Node
        const nodeJwk = createPublicKey(read('test-key-pkcs8-p-521.pem')).export({ format: 'jwk' });
        await convertInput(page).fill(JSON.stringify(nodeJwk));
        await expect.poll(() => outputText(box, 'OpenSSH')).toMatch(/^ecdsa-sha2-nistp521 /);
        expect(sameKey(nodePublicKey(await outputText(box, 'OpenSSH')), createPublicKey(read('test-key-pkcs8-p-521.pem')))).toBe(true);
        // Security keys only have an OpenSSH form
        await convertInput(page).fill(read('test-key-sk-ed25519.pub'));
        await expect(box).toContainText('Security key (FIDO) keys only exist in OpenSSH form');
        await expect(output(box, 'JWK')).toHaveCount(0);
    });

    test('converts PEM and JWK private keys to OpenSSH, hidden until shown', async ({ page }) => {
        await mode(page, 'Convert').click();
        const pem = read('test-key-pkcs8-ed25519.pem');
        await convertInput(page).fill(pem);
        await expect(page.locator('main').getByRole('status').filter({ hasText: 'This is a secret key' })).toContainText('A private key (PRIVATE KEY)');
        await page.getByLabel('Comment', { exact: true }).fill('from openssl');
        await page.getByRole('button', { name: 'Convert to an OpenSSH private key' }).click();
        const box = page.getByRole('region', { name: 'Converted private key' });
        const privateBox = output(box, 'Private key (OpenSSH)');
        await expect(privateBox).toContainText('Hidden');
        await privateBox.getByRole('button', { name: 'Show' }).click();
        const parsed = nodePrivateKey(await privateBox.locator('pre').innerText());
        const original = createPrivateKey(pem);
        expect(parsed.comment).toBe('from openssl');
        expect(sameKey(createPublicKey(parsed.key), createPublicKey(original))).toBe(true);
        expect(pairMatches(parsed.key, createPublicKey(original))).toBe(true);
        const line = await outputText(box, 'Public key');
        expect(sameKey(nodePublicKey(line), createPublicKey(original))).toBe(true);
        expect(line.endsWith(' from openssl')).toBe(true);

        // RSA (PKCS#1) keeps every number: the converted key signs like the original
        await convertInput(page).fill(read('test-key-pkcs1-rsa.pem'));
        await page.getByRole('button', { name: 'Convert to an OpenSSH private key' }).click();
        await privateBox.getByRole('button', { name: 'Show' }).click();
        const rsa = nodePrivateKey(await privateBox.locator('pre').innerText());
        expect(pairMatches(rsa.key, createPublicKey(read('test-key-pkcs1-rsa.pem')))).toBe(true);
        await expectOutput(box, 'Public key', `${read('expected/test-key-pkcs1-rsa.pem.y.txt').trim()} from openssl`);

        // A private JWK
        const jwk = createPrivateKey(read('test-key-pkcs8-p-384.pem')).export({ format: 'jwk' });
        await convertInput(page).fill(JSON.stringify(jwk));
        await page.getByRole('button', { name: 'Convert to an OpenSSH private key' }).click();
        await expect(box).toContainText('from JWK');
        await expectOutput(box, 'Public key', `${read('expected/test-key-pkcs8-p-384.pem.y.txt').trim()} from openssl`);
    });

    test('explains input it can’t read', async ({ page }) => {
        const alert = page.locator('main').getByRole('alert');
        const line = read('test-key-ed25519.pub').trim();
        await inspectInput(page).fill('hello, this is not an SSH key');
        await expect(alert).toContainText('isn’t a key type OpenSSH knows');
        await inspectInput(page).fill(line.slice(0, 61)); // 49 Base64 characters: one too many for a whole group
        await expect(alert).toContainText('isn’t complete Base64');
        await inspectInput(page).fill(line.replace('ssh-ed25519', 'ssh-rsa'));
        await expect(alert).toContainText('The line says ssh-rsa, but the key data is a ssh-ed25519 key.');
        await inspectInput(page).fill(read('test-key-ed25519').split('\n').slice(0, 3).join('\n'));
        await expect(alert).toContainText('has no END line');
        await inspectInput(page).fill(`${line}\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJu+ef20fjFzXgf9`);
        await expect(alert).toContainText('line 2:');
        await expect(alert).toContainText('cut off');
        await expect(cards(page)).toHaveCount(1); // the good line is still shown
        await inspectInput(page).fill('');
        await expect(alert).toHaveCount(0);
        await expect(cards(page)).toHaveCount(0);

        await mode(page, 'Convert').click();
        await convertInput(page).fill('not a key at all');
        await expect(page.locator('main').getByRole('alert')).toContainText('Can’t convert this');
        await convertInput(page).fill(read('test-key-pkcs8-encrypted.pem'));
        await expect(page.locator('main').getByRole('alert')).toContainText('This private key is encrypted.');
        await convertInput(page).fill(read('test-key-pkcs8-ed448.pem'));
        await page.getByRole('button', { name: 'Convert to an OpenSSH private key' }).click();
        await expect(page.locator('main').getByRole('alert')).toContainText('OpenSSH doesn’t support Ed448 keys.');
    });

    test('opens picked and dropped files, and text sent from other tools', async ({ page }) => {
        await page.locator('main input[type="file"]').setInputFiles([
            fileURLToPath(new URL('test-key-ed25519.pub', FIXTURES)),
            fileURLToPath(new URL('known_hosts', FIXTURES)),
        ]);
        await expect(page.locator('main .ssh-file')).toHaveText([/^test-key-ed25519\.pub[\d.]+ (B|KB)$/, /^known_hosts[\d.]+ (B|KB)$/]);
        await expect(cards(page)).toHaveCount(7);
        await expect(cards(page).first()).toContainText('test-key-ed25519.pub');
        await expect(cards(page).nth(1)).toContainText('known_hosts entry · known_hosts · line 2');
        await page.getByRole('button', { name: 'Remove known_hosts' }).click();
        await expect(cards(page)).toHaveCount(1);

        // Dropped on the drop zone
        const dataTransfer = await page.evaluateHandle((text) => {
            const data = new DataTransfer();
            data.items.add(new File([text], 'authorized_keys', { type: '' }));
            return data;
        }, read('authorized_keys'));
        await page.locator('main .drop-zone').dispatchEvent('drop', { dataTransfer });
        await expect(cards(page)).toHaveCount(7);
        await expect(cards(page).nth(6).getByRole('alert')).toContainText('unknown-option');

        // Smart input from Smart Paste, the palette or another tool
        await page.evaluate((text) => {
            window.history.pushState({ usr: { smart: true, input: text }, key: 'smart-ssh', idx: 1 }, '', '/ssh-keys');
            window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
        }, read('test-key-rsa-3072.pub'));
        await expect(card(page, 'test rsa 3072 with spaces')).toBeVisible();
        await expect(inspectInput(page)).toHaveValue(read('test-key-rsa-3072.pub').trim());
        await page.evaluate((text) => {
            window.history.pushState({ usr: { smart: true, input: text, mode: 'convert' }, key: 'smart-ssh-2', idx: 2 }, '', '/ssh-keys');
            window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
        }, read('test-key-rsa-2048.pub.pem'));
        await expect(mode(page, 'Convert')).toHaveAttribute('aria-pressed', 'true');
        await expect(convertInput(page)).toHaveValue(read('test-key-rsa-2048.pub.pem').trim());
    });

    test('fits a 375px screen with every kind of result', async ({ page }) => {
        await page.setViewportSize({ width: 375, height: 740 });
        const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        await inspectInput(page).fill([read('test-key-ed25519-cert.pub'), read('authorized_keys'), read('known_hosts_hashed'), read('test-key-rsa-encrypted'), read('test-key-pkcs8-rsa.pem'), read('test-key-rsa-2048.pub.pem')].join('\n'));
        await page.getByLabel('Check a host name', { exact: true }).fill('git.example.test');
        await expect(page.locator('main .ssh-hostcheck-result')).toContainText('matches');
        expect(await overflow()).toBeLessThanOrEqual(0);
        await mode(page, 'Generate').click();
        await page.getByRole('button', { name: 'Generate key pair' }).click();
        const result = cards(page).filter({ hasText: 'New key pair' });
        await output(result, 'Private key (OpenSSH)').getByRole('button', { name: 'Show' }).click();
        await result.getByText('PEM and JWK', { exact: true }).click();
        expect(await overflow()).toBeLessThanOrEqual(0);
        await mode(page, 'Convert').click();
        await convertInput(page).fill(read('test-key-rsa-3072.pub'));
        await expect(page.getByRole('region', { name: 'Converted public key' })).toBeVisible();
        expect(await overflow()).toBeLessThanOrEqual(0);
    });

    for (const theme of ['light', 'dark']) {
        test(`has no accessibility violations with results shown (${theme})`, async ({ page }) => {
            await useTheme(page, theme);
            await page.goto('/ssh-keys');
            const scan = async () => {
                const { violations } = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
                return violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
            };
            await inspectInput(page).fill([read('test-key-ed25519-cert.pub'), read('authorized_keys'), read('known_hosts_hashed'), read('test-key-ed25519-encrypted'), read('test-key-pkcs8-rsa.pem'), read('test-key-dsa.pub')].join('\n'));
            await page.getByLabel('Check a host name', { exact: true }).fill('git.example.test');
            await expect(page.locator('main .ssh-hostcheck-result')).toContainText('matches');
            await expect(card(page, 'test-user@example.test')).toContainText('Valid: signed by this CA');
            expect(await scan()).toEqual([]);
            await mode(page, 'Generate').click();
            await page.getByRole('button', { name: 'Generate key pair' }).click();
            await expect(cards(page).filter({ hasText: 'New key pair' })).toBeVisible();
            await page.getByText('PEM and JWK', { exact: true }).click();
            expect(await scan()).toEqual([]);
            await mode(page, 'Convert').click();
            await convertInput(page).fill(read('test-key-pkcs8-p-256.pem'));
            await page.getByRole('button', { name: 'Convert to an OpenSSH private key' }).click();
            await expect(page.getByRole('region', { name: 'Converted private key' })).toBeVisible();
            expect(await scan()).toEqual([]);
        });
    }
});
