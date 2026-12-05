import { networkInterfaces } from 'node:os';
import { PORT } from './config.js';

export function normalizeBase(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value).trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export function lanUrls(port = PORT) {
  const found = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' && address.family !== 4) continue;
      if (address.internal) continue;
      found.push({ name, address: address.address });
    }
  }

  const score = (item) => {
    let value = 0;
    if (/virtual|vEthernet|Loopback|VMware|VirtualBox/i.test(item.name)) value -= 100;
    if (item.address.startsWith('169.254.')) value -= 50;
    if (/Wi-?Fi|WLAN|Wireless/i.test(item.name)) value += 30;
    if (/Ethernet|LAN/i.test(item.name)) value += 20;
    return value;
  };

  return found
    .sort((a, b) => score(b) - score(a))
    .map((item) => `http://${item.address}:${port}`);
}

export function requestOrigin(req) {
  const protocol = String(req.get('x-forwarded-proto') || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const host = req.get('x-forwarded-host') || req.get('host');
  return normalizeBase(`${protocol}://${host}`);
}
