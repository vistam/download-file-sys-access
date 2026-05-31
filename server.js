const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const dns = require('dns').promises;
const net = require('net');

const PORT = Number(process.env.PORT || 3000);
const INDEX_PATH = path.join(__dirname, 'index.html');
const FILES_DIR = path.join(__dirname, 'files');

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range,Content-Type');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length,Content-Range,Accept-Ranges,Content-Disposition,Content-Type,ETag,Last-Modified'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateIPv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === '::1') return true;
  if (normalized.startsWith('fe80:')) return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  return false;
}

function isPrivateAddress(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version === 6) return isPrivateIPv6(ip);
  return true;
}

async function validateTargetUrl(rawUrl) {
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    return { ok: false, message: '无效的 URL' };
  }

  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { ok: false, message: '仅支持 http/https URL' };
  }

  if (!target.hostname) {
    return { ok: false, message: 'URL 缺少主机名' };
  }

  if (target.hostname === 'localhost') {
    return { ok: false, message: '禁止访问 localhost' };
  }

  const ipLiteral = net.isIP(target.hostname) ? target.hostname : null;
  if (ipLiteral && isPrivateAddress(ipLiteral)) {
    return { ok: false, message: '禁止访问内网地址' };
  }

  try {
    const { address } = await dns.lookup(target.hostname);
    if (isPrivateAddress(address)) {
      return { ok: false, message: '禁止访问内网地址' };
    }
  } catch {
    return { ok: false, message: '目标主机解析失败' };
  }

  return { ok: true, url: target };
}

function pickUpstreamModule(protocol) {
  return protocol === 'https:' ? https : http;
}

function copyUpstreamHeaders(upstreamHeaders, res) {
  const hopByHop = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailers',
    'transfer-encoding',
    'upgrade'
  ]);

  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (!key) continue;
    const lower = key.toLowerCase();
    if (hopByHop.has(lower)) continue;
    if (typeof value === 'undefined') continue;
    res.setHeader(key, value);
  }
}

function makeUpstreamRequest(targetUrl, req, res, redirectLeft) {
  const upstream = pickUpstreamModule(targetUrl.protocol);
  const range = req.headers.range;
  const headers = {
    'accept-encoding': 'identity',
    'user-agent': req.headers['user-agent'] || 'chunk-download-proxy',
    ...(range ? { range } : {})
  };

  const upstreamReq = upstream.request(
    targetUrl,
    {
      method: req.method,
      headers
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;
      const location = upstreamRes.headers.location;
      const isRedirect =
        [301, 302, 303, 307, 308].includes(status) && typeof location === 'string' && location;

      if (isRedirect && redirectLeft > 0) {
        upstreamRes.resume();
        const nextUrl = new URL(location, targetUrl);
        makeUpstreamRequest(nextUrl, req, res, redirectLeft - 1);
        return;
      }

      if (range && status !== 206) {
        upstreamRes.resume();
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('上游不支持 Range 分片请求（未返回 206 Partial Content）');
        return;
      }

      res.statusCode = status;
      copyUpstreamHeaders(upstreamRes.headers, res);

      if (req.method === 'HEAD') {
        upstreamRes.resume();
        res.end();
        return;
      }

      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    }
    res.end('代理请求失败');
  });

  upstreamReq.end();
}

function parseRangeHeader(range, size) {
  if (typeof range !== 'string') return null;
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const startRaw = match[1];
  const endRaw = match[2];

  let start;
  let end;

  if (startRaw === '' && endRaw === '') return null;

  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number(startRaw);
    if (!Number.isFinite(start) || start < 0) return null;
    end = endRaw === '' ? size - 1 : Number(endRaw);
    if (!Number.isFinite(end) || end < start) return null;
    end = Math.min(end, size - 1);
  }

  if (start >= size) return null;
  return { start, end };
}

async function serveLocalFile(reqUrl, req, res) {
  const name = reqUrl.searchParams.get('name') || '';
  if (!name) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('缺少 name 参数');
    return;
  }

  const safePath = path.normalize(name).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(FILES_DIR, safePath);
  if (!fullPath.startsWith(FILES_DIR + path.sep) && fullPath !== FILES_DIR) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('非法文件路径');
    return;
  }

  let stat;
  try {
    stat = await fs.promises.stat(fullPath);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('文件不存在');
    return;
  }

  if (!stat.isFile()) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('文件不存在');
    return;
  }

  const size = stat.size;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(path.basename(fullPath))}"`);

  const range = parseRangeHeader(req.headers.range, size);
  if (req.headers.range && !range) {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${size}`);
    res.end();
    return;
  }

  if (range) {
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(fullPath, { start: range.start, end: range.end }).pipe(res);
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', String(size));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  setCors(res);

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (reqUrl.pathname === '/') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    fs.createReadStream(INDEX_PATH).pipe(res);
    return;
  }

  if (reqUrl.pathname === '/proxy') {
    const rawTarget = reqUrl.searchParams.get('url') || '';
    const result = await validateTargetUrl(rawTarget);
    if (!result.ok) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(result.message);
      return;
    }

    makeUpstreamRequest(result.url, req, res, 5);
    return;
  }

  if (reqUrl.pathname === '/file') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Method Not Allowed');
      return;
    }
    await serveLocalFile(reqUrl, req, res);
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('Not Found');
});

server.listen(PORT, () => {
  process.stdout.write(`Server listening on http://localhost:${PORT}\n`);
});
