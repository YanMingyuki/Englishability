'use strict';

const http = require('http');
const crypto = require('crypto');

const listenPort = Number(process.env.LISTEN_PORT || 9010);
const upstreamHost = process.env.UPSTREAM_HOST || 'host.docker.internal';
const upstreamPort = Number(process.env.UPSTREAM_PORT || 9008);
const maxHtmlBytes = Number(process.env.HTML_MAX_BYTES || 10 * 1024 * 1024);
const injectStyleNonceBootstrap =
  String(process.env.INJECT_STYLE_NONCE_BOOTSTRAP || 'true').toLowerCase() === 'true';

const source = (name, fallback) => process.env[name] || fallback;

function buildCsp(nonce) {
  const script = source('CSP_SCRIPT_SRC', "'self'");
  const style = source('CSP_STYLE_SRC', "'self'");
  const styleAttr = source('CSP_STYLE_ATTR_SRC', "'none'");
  const image = source('CSP_IMG_SRC', "'self' data: blob:");
  const font = source('CSP_FONT_SRC', "'self' data:");
  const connect = source('CSP_CONNECT_SRC', "'self'");
  const extra = source(
    'CSP_EXTRA',
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests"
  );

  return [
    "default-src 'self'",
    `script-src ${script} 'nonce-${nonce}'`,
    `style-src ${style}`,
    `style-src-elem ${style} 'nonce-${nonce}'`,
    `style-src-attr ${styleAttr}`,
    `img-src ${image}`,
    `font-src ${font}`,
    `connect-src ${connect}`,
    extra.replace(/^;+|;+$/g, '')
  ].filter(Boolean).join('; ');
}

function buildStyleNonceBootstrap(nonce) {
  return `<script nonce="${nonce}" data-csp-nonce-bootstrap>(function(){` +
    `var m=document.querySelector('meta[name="csp-nonce"]');` +
    `var n=m&&m.getAttribute('content');if(!n)return;` +
    `function a(e){if(e&&e.tagName==='STYLE'&&!e.getAttribute('nonce'))e.setAttribute('nonce',n);}` +
    `var p=Node.prototype.appendChild;Node.prototype.appendChild=function(e){a(e);return p.call(this,e);};` +
    `var i=Node.prototype.insertBefore;Node.prototype.insertBefore=function(e,r){a(e);return i.call(this,e,r);};` +
    `})();</script>`;
}

function cleanHopByHopHeaders(headers) {
  const result = { ...headers };
  for (const name of [
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade'
  ]) {
    delete result[name];
  }
  return result;
}

function sendError(res, status, message) {
  if (!res.headersSent) {
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
  }
  res.end(message);
}

const server = http.createServer((req, res) => {
  if (req.url === '/__nonce_health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok\n');
    return;
  }

  const wantsHtml =
    String(req.headers.accept || '').includes('text/html') ||
    req.headers['sec-fetch-dest'] === 'document';

  const requestHeaders = cleanHopByHopHeaders(req.headers);
  requestHeaders.host = `${upstreamHost}:${upstreamPort}`;

  if (wantsHtml) {
    requestHeaders['accept-encoding'] = 'identity';
    delete requestHeaders['if-none-match'];
    delete requestHeaders['if-modified-since'];
  }

  const upstreamRequest = http.request({
    hostname: upstreamHost,
    port: upstreamPort,
    path: req.url,
    method: req.method,
    headers: requestHeaders,
    timeout: 120000
  }, upstreamResponse => {
    const contentType = String(upstreamResponse.headers['content-type'] || '').toLowerCase();
    const isHtml = contentType.includes('text/html');

    if (!isHtml) {
      res.writeHead(
        upstreamResponse.statusCode || 502,
        cleanHopByHopHeaders(upstreamResponse.headers)
      );
      upstreamResponse.pipe(res);
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    upstreamResponse.on('data', chunk => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxHtmlBytes) {
        aborted = true;
        upstreamResponse.destroy();
        sendError(res, 502, 'HTML response exceeded HTML_MAX_BYTES');
        return;
      }
      chunks.push(chunk);
    });

    upstreamResponse.on('end', () => {
      if (aborted) return;

      const nonce = crypto.randomBytes(32).toString('base64');
      let html = Buffer.concat(chunks).toString('utf8');

      if (html.includes('__CSP_NONCE__')) {
        html = html.replaceAll('__CSP_NONCE__', nonce);
      } else if (!/<meta\s+name=["']csp-nonce["']/i.test(html)) {
        html = html.replace(
          /<head([^>]*)>/i,
          `<head$1>\n<meta name="csp-nonce" content="${nonce}">`
        );
      } else {
        html = html.replace(
          /(<meta\s+name=["']csp-nonce["']\s+content=["'])[^"']*(["'][^>]*>)/i,
          `$1${nonce}$2`
        );
      }

      if (injectStyleNonceBootstrap && !html.includes('data-csp-nonce-bootstrap')) {
        const bootstrap = buildStyleNonceBootstrap(nonce);
        html = html.replace(
          /(<meta\s+name=["']csp-nonce["'][^>]*>)/i,
          `$1\n${bootstrap}`
        );
      }

      const headers = cleanHopByHopHeaders(upstreamResponse.headers);
      for (const name of [
        'content-length', 'content-encoding', 'etag', 'last-modified',
        'content-security-policy', 'content-security-policy-report-only'
      ]) {
        delete headers[name];
      }

      headers['content-security-policy'] = buildCsp(nonce);
      headers['cache-control'] = 'no-store, no-cache, private, max-age=0, must-revalidate';
      headers.pragma = 'no-cache';
      headers.expires = '0';
      headers['x-content-type-options'] = 'nosniff';

      res.writeHead(upstreamResponse.statusCode || 200, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(html);
    });
  });

  upstreamRequest.on('timeout', () => {
    upstreamRequest.destroy(new Error('upstream timeout'));
  });

  upstreamRequest.on('error', error => {
    sendError(res, 502, `Frontend unavailable: ${error.message}`);
  });

  req.pipe(upstreamRequest);
});

server.listen(listenPort, '0.0.0.0', () => {
  console.log(`Nonce Proxy listening on 0.0.0.0:${listenPort}`);
  console.log(`HTML upstream: http://${upstreamHost}:${upstreamPort}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

