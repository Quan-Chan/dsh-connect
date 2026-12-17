/**
 * Connect 插件三个 HTTP 入口共用的响应、请求体与令牌比较工具。
 * 只处理 Node http 的请求/响应对象，不持有业务状态。
 */

import { timingSafeEqual } from 'node:crypto';

export const MAX_ERROR_CHARS = 300;

/** 给错误附加 HTTP 状态与稳定 code；处理函数在顶层读取它们。 */
export function httpError(status, code, message) {
  return Object.assign(new Error(String(message)), { status, code });
}

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

export function sendText(res, status, text, contentType, extraHeaders) {
  res.writeHead(status, Object.assign({
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }, extraHeaders || {}));
  res.end(text);
}

/** EA2A 的 JSON 媒体类型：application/json，可带 charset=utf-8。 */
export function isJsonContentType(value) {
  const raw = String(value || '').trim().toLowerCase();
  const parts = raw.split(';');
  if (parts[0].trim() !== 'application/json') return false;
  for (const part of parts.slice(1)) {
    const text = part.trim();
    if (!text) continue;
    const at = text.indexOf('=');
    if (at < 0) return false;
    if (text.slice(0, at).trim() !== 'charset') return false;
    let charset = text.slice(at + 1).trim();
    if (charset.length >= 2 && charset.startsWith('"') && charset.endsWith('"')) {
      charset = charset.slice(1, -1).trim();
    }
    if (charset !== 'utf-8' && charset !== 'utf8') return false;
  }
  return true;
}

/** 读请求体；超过 maxBytes 回 413 并停止收集。返回 UTF-8 字符串。 */
export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(httpError(413, 'payload_too_large', 'request body exceeds ' + maxBytes + ' bytes'));
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

/** 常量时间比较；长度不同直接不相等。 */
export function sameToken(expected, actual) {
  const left = Buffer.from(String(expected || ''));
  const right = Buffer.from(String(actual || ''));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 读取 Bearer 头；缺失或格式不对返回空串。 */
export function bearerOf(req) {
  const hit = /^Bearer (\S+)$/.exec(String((req.headers && req.headers.authorization) || '').trim());
  return hit ? hit[1] : '';
}

/** 截断到错误上限，避免把长响应正文塞进错误。 */
export function errorSummary(text) {
  return String(text || '').slice(0, MAX_ERROR_CHARS);
}
