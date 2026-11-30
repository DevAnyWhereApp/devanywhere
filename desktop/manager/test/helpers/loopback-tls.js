// Runtime loopback TLS fixture. The frozen predecessor shipped a long-lived PEM
// file (`loopback-tls.json`, key valid until 2046); a committed private key is a
// secret-shaped artifact in a public tree even when it only ever trusts
// 127.0.0.1, so the public form generates the pair in memory at test time
// (devDependency `selfsigned`, pure JS — no openssl CLI dependency).
//
// Shape-compatible with what the old fixture provided: `{ cert, key }` PEM
// strings, `cert` for the HTTPS server AND for the `NODE_EXTRA_CA_CERTS` file
// the child process is handed. The certificate covers IP 127.0.0.1 via SAN (a
// TLS client no longer falls back to CN), so verification stays the ordinary
// one: the same handshake without the certificate fails with
// DEPTH_ZERO_SELF_SIGNED_CERT rather than being disabled.
import selfsigned from 'selfsigned';

const GENERATE_OPTS = {
  keySize: 2048,
  algorithm: 'sha256',
  // selfsigned v5 is async and takes validity as dates (`days` is gone).
  notAfterDate: (() => {
    const notAfter = new Date();
    notAfter.setDate(notAfter.getDate() + 7300); // 20 years, like the old fixture's horizon
    return notAfter;
  })(),
  extensions: [
    { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }], critical: true },
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyCertSign: true, critical: true },
  ],
};

let cached = null;

/**
 * The loopback certificate pair, generated once per test process.
 * @returns {Promise<{cert: string, key: string}>} PEM strings for 127.0.0.1.
 */
export async function loopbackTlsFixture() {
  if (!cached) {
    const pems = await selfsigned.generate([{ name: 'commonName', value: '127.0.0.1' }], GENERATE_OPTS);
    cached = { cert: pems.cert, key: pems.private };
  }
  return cached;
}
