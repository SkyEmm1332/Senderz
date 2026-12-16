import crypto from 'node:crypto';
import fs from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import forge from 'node-forge';
import {
  CA_CERT_FILE,
  CA_KEY_FILE,
  SERVER_CERT_FILE,
  SERVER_KEY_FILE,
  SERVER_META_FILE,
  TLS_DIR,
} from './config.js';

function randomSerial() {
  const bytes = crypto.randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) || 0x01;
  return bytes.toString('hex');
}

function currentNames() {
  const ips = new Set(['127.0.0.1', '::1']);
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses || []) {
      if ((address.family === 'IPv4' || address.family === 4) && !address.internal) {
        ips.add(address.address);
      }
    }
  }
  const host = String(hostname() || '')
    .trim()
    .toLowerCase();
  const hostnames = new Set(['localhost']);
  if (host && /^[a-z0-9.-]+$/.test(host)) hostnames.add(host);
  return {
    ips: [...ips].sort(),
    hostnames: [...hostnames].sort(),
  };
}

function createCa() {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date(Date.now() - 5 * 60 * 1000);
  cert.validity.notAfter = new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000);
  const attrs = [
    { name: 'commonName', value: 'Senderz Local CA' },
    { name: 'organizationName', value: 'Senderz' },
    { shortName: 'OU', value: 'Local' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert),
    cert,
  };
}

function createServerCert(caCertPem, caKeyPem, names) {
  const caCert = forge.pki.certificateFromPem(caCertPem);
  const caKey = forge.pki.privateKeyFromPem(caKeyPem);
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date(Date.now() - 5 * 60 * 1000);
  cert.validity.notAfter = new Date(Date.now() + 397 * 24 * 60 * 60 * 1000);
  cert.setSubject([
    { name: 'commonName', value: 'Senderz Local' },
    { name: 'organizationName', value: 'Senderz' },
  ]);
  cert.setIssuer(caCert.subject.attributes);
  const altNames = [
    ...names.hostnames.map((value) => ({ type: 2, value })),
    ...names.ips.map((ip) => ({ type: 7, ip })),
  ];
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(caKey, forge.md.sha256.create());
  return {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert),
  };
}

function writeSecret(file, content) {
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
}

function writePublic(file, content) {
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o644 });
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readMeta() {
  const text = readText(SERVER_META_FILE);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sameNames(meta, names) {
  return (
    meta &&
    Array.isArray(meta.ips) &&
    Array.isArray(meta.hostnames) &&
    meta.ips.join(',') === names.ips.join(',') &&
    meta.hostnames.join(',') === names.hostnames.join(',')
  );
}

export function ensureTlsMaterial() {
  fs.mkdirSync(TLS_DIR, { recursive: true });
  const names = currentNames();
  let caKeyPem = readText(CA_KEY_FILE);
  let caCertPem = readText(CA_CERT_FILE);
  if (!caKeyPem || !caCertPem) {
    const ca = createCa();
    caKeyPem = ca.keyPem;
    caCertPem = ca.certPem;
    writeSecret(CA_KEY_FILE, caKeyPem);
    writePublic(CA_CERT_FILE, caCertPem);
  }

  let serverKeyPem = readText(SERVER_KEY_FILE);
  let serverCertPem = readText(SERVER_CERT_FILE);
  const meta = readMeta();
  if (!serverKeyPem || !serverCertPem || !sameNames(meta, names)) {
    const leaf = createServerCert(caCertPem, caKeyPem, names);
    serverKeyPem = leaf.keyPem;
    serverCertPem = leaf.certPem;
    writeSecret(SERVER_KEY_FILE, serverKeyPem);
    writePublic(SERVER_CERT_FILE, serverCertPem);
    writePublic(SERVER_META_FILE, JSON.stringify({ ...names, generatedAt: new Date().toISOString() }, null, 2));
  }

  return {
    key: serverKeyPem,
    cert: serverCertPem,
    caCertPem,
    names,
  };
}
