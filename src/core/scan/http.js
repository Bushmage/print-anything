// Plain web requests, the way scanners need them.
import http from 'node:http';
import https from 'node:https';

const LIMIT = 600 << 20; // the largest page any scanner sends, with room to spare

/**
 * @param {string} url
 * @param {{method?: string, body?: string, type?: string, host?: string, timeout?: number, signal?: AbortSignal, headersOnly?: boolean}} options
 * @returns {Promise<{status: number, headers: object, body: Buffer}>}
 */
export function request(url, { method = 'GET', body, type = 'text/xml', host, timeout = 15_000, signal, headersOnly = false } = {}, hops = 3) {
  const u = new URL(url);
  const secure = u.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (secure ? 443 : 80), path: u.pathname + u.search, method, signal, agent: false,
      // Scanners ship self-signed certificates; there is no authority that could vouch for them.
      rejectUnauthorized: false,
      headers: { Host: host ?? u.host, Accept: '*/*', Connection: 'close', ...(body !== undefined ? { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) } : {}) },
    });
    const fail = (e) => { req.destroy(); reject(e); };
    req.setTimeout(timeout, () => fail(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.on('response', (res) => {
      const { statusCode: status, headers } = res;
      if (status >= 301 && status <= 308 && status !== 304 && headers.location && method === 'GET' && hops) {
        res.resume();
        const next = new URL(headers.location, u);
        // Usually from plain to encrypted. Never off to some other machine.
        if (next.hostname !== u.hostname) return reject(new Error('Sent to another address'));
        return resolve(request(next.href, { method, host, timeout, signal }, hops - 1));
      }
      // Some printers hang up straight after the headers.
      if (headersOnly) { res.on('error', () => {}); res.resume(); return resolve({ status, headers, body: Buffer.alloc(0) }); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > LIMIT) fail(new Error('The reply is too large')); else chunks.push(c); });
      res.on('error', fail);
      res.on('end', () => (res.complete ? resolve({ status, headers, body: Buffer.concat(chunks) }) : fail(Object.assign(new Error('The reply was cut short'), { code: 'ECONNRESET' }))));
    });
    req.end(body);
  });
}

/** Split a multipart reply into the bodies of its parts. */
export function multipart({ headers, body }) {
  const mark = /boundary="?([^";]+)"?/i.exec(headers['content-type'] ?? '')?.[1];
  if (!mark) return [body];
  const line = Buffer.from(`--${mark}`);
  const parts = [];
  let at = body.indexOf(line);
  while (at >= 0) {
    const start = at + line.length;
    if (body.toString('latin1', start, start + 2) === '--') break;
    const next = body.indexOf(line, start);
    const gap = body.indexOf('\r\n\r\n', start);
    if (gap < 0 || (next >= 0 && gap > next)) break;
    let end = next < 0 ? body.length : next;
    if (next >= 0 && body.toString('latin1', end - 2, end) === '\r\n') end -= 2;
    parts.push(body.subarray(gap + 4, end));
    at = next;
  }
  return parts;
}
