'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const upstreamPort = 19008;
const proxyPort = 19010;

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    '<!doctype html><html><head>' +
    '<meta name="csp-nonce" content="__CSP_NONCE__">' +
    '<script defer src="/app.js"></script>' +
    '</head><body><div id="app"></div></body></html>'
  );
});

function nonceFromHeader(value) {
  const match = String(value || '').match(/'nonce-([^']+)'/);
  return match ? match[1] : '';
}

function nonceFromHtml(value) {
  const match = value.match(/<meta name="csp-nonce" content="([^"]+)">/);
  return match ? match[1] : '';
}

async function waitForProxy() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${proxyPort}/__nonce_health`);
      if (response.ok) return;
    } catch (_) {
      // Proxy is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Nonce Proxy did not become healthy');
}

async function main() {
  const proxy = spawn(process.execPath, [path.join(__dirname, '..', 'nonce-proxy', 'server.js')], {
    env: {
      ...process.env,
      LISTEN_PORT: String(proxyPort),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(upstreamPort),
      CSP_SCRIPT_SRC: "'self'",
      CSP_STYLE_SRC: "'self' https://fonts.googleapis.com",
      CSP_STYLE_ATTR_SRC: "'unsafe-inline'",
      CSP_IMG_SRC: "'self' data: blob:",
      CSP_FONT_SRC: "'self' data:",
      CSP_CONNECT_SRC: "'self'",
      INJECT_STYLE_NONCE_BOOTSTRAP: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await new Promise((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(upstreamPort, '127.0.0.1', resolve);
    });
    await waitForProxy();
    const first = await fetch(`http://127.0.0.1:${proxyPort}/`, {
      headers: { Accept: 'text/html' }
    });
    const firstHtml = await first.text();
    const second = await fetch(`http://127.0.0.1:${proxyPort}/`, {
      headers: { Accept: 'text/html' }
    });
    const secondHtml = await second.text();

    const firstCsp = first.headers.get('content-security-policy');
    const secondCsp = second.headers.get('content-security-policy');
    const firstHeaderNonce = nonceFromHeader(firstCsp);
    const secondHeaderNonce = nonceFromHeader(secondCsp);
    const firstHtmlNonce = nonceFromHtml(firstHtml);
    const secondHtmlNonce = nonceFromHtml(secondHtml);

    assert(firstHeaderNonce, 'first CSP nonce is missing');
    assert(secondHeaderNonce, 'second CSP nonce is missing');
    assert.strictEqual(firstHeaderNonce, firstHtmlNonce, 'first nonce mismatch');
    assert.strictEqual(secondHeaderNonce, secondHtmlNonce, 'second nonce mismatch');
    assert.notStrictEqual(firstHeaderNonce, secondHeaderNonce, 'nonce was reused');
    assert(firstCsp.includes("style-src-elem 'self' https://fonts.googleapis.com 'nonce-"));
    assert(firstCsp.includes("style-src-attr 'unsafe-inline'"));
    assert(!/style-src [^;]*unsafe-inline/.test(firstCsp));
    assert(firstHtml.includes('data-csp-nonce-bootstrap'));
    assert(firstHtml.includes(`<script nonce="${firstHeaderNonce}"`));
    assert(!firstHtml.includes('__CSP_NONCE__'));
    assert(first.headers.get('cache-control').includes('no-store'));

    console.log('PASS: nonce, CSP elem/attr, bootstrap and no-store are valid');
  } finally {
    proxy.kill('SIGTERM');
    if (upstream.listening) {
      await new Promise(resolve => upstream.close(resolve));
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

