// Runtime TLS fixture tests: the loopback certificate used by the child-process
// tests is generated in memory at test time (devDependency `selfsigned`) — no
// static private key ships in this repository. The frozen predecessor checked
// in a long-lived PEM fixture; the public form must not, because a committed
// key is a secret-shaped artifact in a public tree even when it only trusts
// 127.0.0.1.
//
// The property under test: the generated pair is a real certificate for
// 127.0.0.1 (a TLS client that is handed it accepts the handshake), and the
// verification stays real — without the certificate the same handshake fails
// with a self-signed-cert error rather than being disabled.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { createPrivateKey } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { test } from 'node:test';

import { loopbackTlsFixture } from './helpers/loopback-tls.js';

test('loopback TLS fixture is generated at runtime; the static key file is gone', async () => {
  const fixture = await loopbackTlsFixture();
  // Parse, don't string-match: the pair must be real, usable crypto material —
  // an RSA-2048 key and a self-signed certificate naming 127.0.0.1 by SAN
  // (TLS clients do not fall back to the CN).
  const key = createPrivateKey(fixture.key);
  assert.equal(key.asymmetricKeyType, 'rsa');
  assert.equal(key.asymmetricKeyDetails?.modulusLength, 2048);
  const cert = new X509Certificate(fixture.cert);
  assert.match(cert.subject, /127\.0\.0\.1/);
  assert.match(cert.subjectAltName, /127\.0\.0\.1/, 'SAN must cover the loopback IP');
  assert.equal(
    fs.existsSync(path.join(import.meta.dirname, 'helpers', 'loopback-tls.json')),
    false,
    'the static PEM fixture must not ship in the public repository',
  );
});

test('the generated pair negotiates a real TLS handshake for 127.0.0.1', async () => {
  const fixture = await loopbackTlsFixture();
  const server = https.createServer({ key: fixture.key, cert: fixture.cert }, (request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('loopback');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const trusted = await new Promise((resolve, reject) => {
      https.get({ host: '127.0.0.1', port, path: '/', ca: fixture.cert }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(trusted, 200, 'with the fixture as CA the handshake is the ordinary one');

    const untrusted = await new Promise((resolve) => {
      https.get({ host: '127.0.0.1', port, path: '/' }, (response) => {
        response.resume();
        resolve(`accepted ${response.statusCode}`);
      }).on('error', (error) => resolve(`rejected ${error.code}`));
    });
    assert.match(
      untrusted,
      /^rejected (DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/,
      'without the CA the same handshake must fail — the fixture must not disable verification',
    );
  } finally {
    server.close();
  }
});
