#!/usr/bin/env bash
# Regenerates the SSH fixtures used by src/utils/ssh.test.js,
# src/utils/sshPrivate.test.js and tests/ssh_keys.spec.js.
#
# Every private key in this folder (the test-key-* files without .pub) is a
# throwaway TEST key made only for this test suite. It protects nothing: never
# use any of them for anything real. The passphrase of the encrypted ones is
# "test-passphrase".
#
# Made with the ssh-keygen of Git for Windows (OpenSSH_9.6p1, OpenSSL 3.2.1),
# OpenSSL 3.2 and Node.js. Run from anywhere:
#   bash tests/fixtures/ssh/generate.sh
# Regenerating makes new keys, so the values hard-coded in the unit tests
# (copied from the ssh-keygen output saved in expected/) must be updated after.
#
# Every ssh-keygen call passes -C: its default comment is user@host, which
# shouldn't end up in the repository.
set -euo pipefail
cd "$(dirname "$0")"
export TZ=UTC # ssh-keygen -L prints validity times in the local zone

# Everything is made in a scratch folder and moved in at the end, so old files
# never mix with new ones (and ssh-keygen never asks to overwrite).
work=".work"
rm -rf "$work"
mkdir -p "$work/expected"
trap 'rm -rf "$work"' EXIT
cd "$work"

pass="test-passphrase"
key() { # key <file> <ssh-keygen options…>
  local file="$1"
  shift
  ssh-keygen -q -N '' "$@" -f "$file"
}

# ---------------------------------------------------------------------------
# 1. One key of each type. rsa-2048 has no comment; rsa-3072's has spaces.
# ---------------------------------------------------------------------------
key test-key-ed25519 -t ed25519 -C 'test-ed25519@example.test'
key test-key-ecdsa-256 -t ecdsa -b 256 -C 'test-ecdsa-256'
key test-key-ecdsa-384 -t ecdsa -b 384 -C 'test-ecdsa-384'
key test-key-ecdsa-521 -t ecdsa -b 521 -C 'test-ecdsa-521'
key test-key-rsa-2048 -t rsa -b 2048 -C ''
key test-key-rsa-3072 -t rsa -b 3072 -C 'test rsa 3072 with spaces'
key test-key-dsa -t dsa -C 'test-dsa'

# Encrypted keys: ssh-keygen's defaults (aes256-ctr, bcrypt, 24 rounds), and 8 rounds
ssh-keygen -q -t ed25519 -N "$pass" -C 'test encrypted ed25519' -f test-key-ed25519-encrypted
ssh-keygen -q -t rsa -b 2048 -a 8 -N "$pass" -C 'test encrypted rsa' -f test-key-rsa-encrypted

# Security key (FIDO) public keys can't be made without a device, so they are
# built from the Ed25519 and P-256 keys above with the usual "ssh:" application.
node --input-type=module - test-key-ed25519.pub test-key-ecdsa-256.pub <<'EOF'
import fs from 'node:fs'
const [edFile, ecFile] = process.argv.slice(2)
const str = (b) => { const n = Buffer.alloc(4); n.writeUInt32BE(Buffer.byteLength(b)); return Buffer.concat([n, Buffer.from(b)]) }
const fields = (file) => {
  const blob = Buffer.from(fs.readFileSync(file, 'utf8').split(' ')[1], 'base64')
  const out = []
  for (let p = 0; p < blob.length;) { const n = blob.readUInt32BE(p); out.push(blob.subarray(p + 4, p + 4 + n)); p += 4 + n }
  return out
}
const [, pk] = fields(edFile)
const [, curve, point] = fields(ecFile)
const ed = Buffer.concat([str('sk-ssh-ed25519@openssh.com'), str(pk), str('ssh:')])
const ec = Buffer.concat([str('sk-ecdsa-sha2-nistp256@openssh.com'), str(curve), str(point), str('ssh:')])
fs.writeFileSync('test-key-sk-ed25519.pub', `sk-ssh-ed25519@openssh.com ${ed.toString('base64')} test-sk-ed25519\n`)
fs.writeFileSync('test-key-sk-ecdsa.pub', `sk-ecdsa-sha2-nistp256@openssh.com ${ec.toString('base64')} test-sk-ecdsa\n`)
EOF

# ---------------------------------------------------------------------------
# 2. Certificates from three test CAs (Ed25519, RSA and ECDSA signatures)
# ---------------------------------------------------------------------------
key test-key-ca -t ed25519 -C 'test-ca-ed25519'
key test-key-ca-rsa -t rsa -b 2048 -C 'test-ca-rsa'
key test-key-ca-ecdsa -t ecdsa -b 384 -C 'test-ca-ecdsa'

# User certificate: principals, both critical options, the default extensions
ssh-keygen -q -s test-key-ca -I 'test-user@example.test' -n alice,bob \
  -O force-command=/usr/bin/true -O source-address=192.0.2.0/24,2001:db8::/32 \
  -V 20250101000000Z:20350101000000Z -z 42 test-key-ed25519.pub
# Host certificate, valid forever, signed with rsa-sha2-512
ssh-keygen -q -s test-key-ca-rsa -h -I 'host.example.test' -n host.example.test,192.0.2.10 \
  -V always:forever -z 7 test-key-ecdsa-256.pub
# Expired user certificate with only two extensions, signed by the ECDSA CA
ssh-keygen -q -s test-key-ca-ecdsa -I 'expired-cert' -n carol \
  -O clear -O permit-pty -O permit-agent-forwarding \
  -V 20200101000000Z:20210101000000Z -z 18446744073709551615 test-key-rsa-3072.pub
# Security key certificate without principals
ssh-keygen -q -s test-key-ca -I 'sk-cert' -V 20250601000000Z:forever test-key-sk-ed25519.pub

# ---------------------------------------------------------------------------
# 3. authorized_keys with options, and known_hosts (plain, then hashed)
# ---------------------------------------------------------------------------
pub() { cut -d' ' -f1,2 "$1"; }
{
  echo '# authorized_keys test fixture'
  echo "$(pub test-key-ed25519.pub) alice@laptop"
  echo "from=\"192.0.2.0/24,!192.0.2.66\",command=\"echo \\\"hello world\\\"\",no-pty,no-port-forwarding $(pub test-key-ecdsa-256.pub) ci deploy key"
  echo "restrict,pty,expiry-time=\"20300101\" $(pub test-key-rsa-3072.pub)"
  echo ''
  echo "no-agent-forwarding,environment=\"GIT_AUTHOR=ci\",permitopen=\"db.example.test:5432\",expiry-time=\"20200101Z\" $(pub test-key-ecdsa-384.pub) expired key"
  echo "cert-authority,principals=\"alice,bob\" $(pub test-key-ca.pub) users CA"
  echo "no-touch-required,verify-required $(pub test-key-sk-ed25519.pub) security key"
  echo "   unknown-option $(pub test-key-ecdsa-521.pub) not accepted by sshd"
} > authorized_keys

{
  echo '# known_hosts test fixture'
  echo "git.example.test,192.0.2.10 $(pub test-key-ed25519.pub)"
  echo "[ssh.example.test]:2222 $(pub test-key-ecdsa-256.pub)"
  echo "*.wild.example.test,!bad.wild.example.test $(pub test-key-rsa-3072.pub) wildcard with a comment"
  echo "@cert-authority *.example.test $(pub test-key-ca.pub)"
  echo "@revoked revoked.example.test $(pub test-key-ecdsa-384.pub)"
  echo "Mixed.Case.Example.Test $(pub test-key-ecdsa-521.pub)"
} > known_hosts
cp known_hosts known_hosts_hashed
ssh-keygen -q -H -f known_hosts_hashed > /dev/null 2>&1
rm -f known_hosts_hashed.old

# ---------------------------------------------------------------------------
# 4. Other formats: PEM and RFC 4716 public keys, PEM private keys
# ---------------------------------------------------------------------------
ssh-keygen -e -m PKCS8 -f test-key-ecdsa-256.pub > test-key-ecdsa-256.pub.pem
ssh-keygen -e -m PKCS8 -f test-key-rsa-2048.pub > test-key-rsa-2048.pub.pem
ssh-keygen -e -m PEM -f test-key-rsa-2048.pub > test-key-rsa-2048.pkcs1.pem
# ssh-keygen -e writes "converted by user@host" in the comment: replace it
ssh-keygen -e -f test-key-ecdsa-384.pub | sed 's/^Comment: .*/Comment: "384-bit ECDSA test key"/' > test-key-ecdsa-384.rfc4716.pub

openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out test-key-pkcs8-rsa.pem 2> /dev/null
openssl pkey -in test-key-pkcs8-rsa.pem -traditional -out test-key-pkcs1-rsa.pem
for curve in P-256 P-384 P-521; do
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:$curve -out "test-key-pkcs8-${curve,,}.pem"
done
openssl ec -in test-key-pkcs8-p-256.pem -out test-key-sec1-p-256.pem 2> /dev/null
openssl genpkey -algorithm ed25519 -out test-key-pkcs8-ed25519.pem
openssl pkey -in test-key-pkcs8-ed25519.pem -pubout -out test-key-pkcs8-ed25519.pub.pem
openssl genpkey -algorithm ed448 -out test-key-pkcs8-ed448.pem
openssl pkcs8 -topk8 -in test-key-pkcs8-p-256.pem -passout "pass:$pass" -out test-key-pkcs8-encrypted.pem
# OpenSSL builds for Windows write CRLF; the fixtures are LF (see .gitattributes)
sed -i 's/\r$//' ./*.pem ./*.pub

# ---------------------------------------------------------------------------
# 5. What ssh-keygen prints for them (the tests compare with these)
# ---------------------------------------------------------------------------
pubs=(test-key-ed25519 test-key-ecdsa-256 test-key-ecdsa-384 test-key-ecdsa-521 test-key-rsa-2048 test-key-rsa-3072 test-key-dsa
  test-key-sk-ed25519 test-key-sk-ecdsa test-key-ed25519-encrypted test-key-rsa-encrypted test-key-ca test-key-ca-rsa test-key-ca-ecdsa)
for name in "${pubs[@]}"; do
  ssh-keygen -lvf "$name.pub" > "expected/$name.pub.lv.txt"
  ssh-keygen -E md5 -lf "$name.pub" > "expected/$name.pub.md5.txt"
done
for name in test-key-ed25519-cert test-key-ecdsa-256-cert test-key-rsa-3072-cert test-key-sk-ed25519-cert; do
  ssh-keygen -lvf "$name.pub" > "expected/$name.pub.lv.txt"
  ssh-keygen -Lf "$name.pub" > "expected/$name.pub.L.txt"
done
# A private key on its own (no .pub beside it): the comment comes from the key, or "no comment" when encrypted
mkdir alone
for name in test-key-ed25519 test-key-rsa-2048 test-key-ed25519-encrypted test-key-ecdsa-521; do
  cp "$name" alone/
  (cd alone && ssh-keygen -lf "$name") > "expected/$name.lf.txt"
done
rm -rf alone
for name in authorized_keys known_hosts known_hosts_hashed; do
  ssh-keygen -lf "$name" > "expected/$name.lf.txt"
done
for host in git.example.test 192.0.2.10 '[ssh.example.test]:2222' ssh.example.test a.wild.example.test bad.wild.example.test \
  revoked.example.test other.example.test mixed.case.example.test Mixed.Case.Example.Test nothing.test; do
  echo "## $host"
  ssh-keygen -F "$host" -f known_hosts_hashed || true
done > expected/known_hosts_hashed.F.txt
ssh-keygen -i -m PKCS8 -f test-key-ecdsa-256.pub.pem > expected/test-key-ecdsa-256.pub.pem.i.txt
ssh-keygen -i -m PKCS8 -f test-key-rsa-2048.pub.pem > expected/test-key-rsa-2048.pub.pem.i.txt
ssh-keygen -i -m PEM -f test-key-rsa-2048.pkcs1.pem > expected/test-key-rsa-2048.pkcs1.pem.i.txt
ssh-keygen -i -f test-key-ecdsa-384.rfc4716.pub > expected/test-key-ecdsa-384.rfc4716.pub.i.txt
for name in test-key-pkcs8-rsa test-key-pkcs1-rsa test-key-pkcs8-p-256 test-key-pkcs8-p-384 test-key-pkcs8-p-521 test-key-sec1-p-256; do
  ssh-keygen -y -f "$name.pem" > "expected/$name.pem.y.txt"
done

cd ..
rm -rf expected
mv "$work/expected" expected
mv "$work"/* .
echo "Fixtures written to $(pwd)"
