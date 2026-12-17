/**
 * EA2A Key 表：读取、校验、写回、鉴权与会话范围判定。
 *
 * 输入：Key 文件路径、管理操作与请求令牌。
 * 输出：公开 Key 形状、摘要、会话范围与认证结果。
 * 不变量：
 *   - 文件只存 SHA-256 摘要，令牌只在 create 的返回值中出现。
 *   - sessions 规则只有 all、allow、deny；省略按 all，写了但不合法就跳过该行。
 *   - 摘要用常量时间比较；命中后才检查 enabled。
 *   - 令牌、摘要与 Authorization 头不进入日志或错误文本。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const EA2A_KEY_MODES = ['all', 'allow', 'deny'];
const EA2A_KEY_FILE_NAME = 'ea2a-keys.json';

const HASH_RE = /^sha256:([0-9a-fA-F]{64})$/;

/** profile 目录：DSH 运行时设置 DSH_PROFILE_DIR，未设置时用 ~/.dsh。 */
function profileDirOf() {
  const raw = process.env.DSH_PROFILE_DIR;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return path.join(os.homedir(), '.dsh');
}

/** 默认 Key 文件：<profile>/connect/ea2a-keys.json。 */
function defaultKeyFile() {
  return path.join(profileDirOf(), 'connect', EA2A_KEY_FILE_NAME);
}

/** 配置的 keyFile：绝对路径原样使用，相对路径按 profile 目录解析。 */
export function resolveKeyFile(raw) {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!text) return defaultKeyFile();
  return path.isAbsolute(text) ? text : path.resolve(profileDirOf(), text);
}

function describe(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (error) {
    return Object.prototype.toString.call(value);
  }
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, code: 'bad_request' });
}

function defaultSessions() {
  return { mode: 'all', list: [] };
}

/** 管理正文里的 sessions 规则；给出的规则必须写清 mode。null/undefined 在 create 中按 all。 */
function sessionsOfBody(value) {
  if (value === undefined || value === null) return defaultSessions();
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('sessions must be an object, got ' + describe(value));
  }
  const mode = value.mode === undefined ? '' : String(value.mode);
  if (EA2A_KEY_MODES.indexOf(mode) < 0) {
    throw badRequest('sessions.mode must be all, allow or deny, got ' + describe(value.mode));
  }
  if (value.list !== undefined && !Array.isArray(value.list)) {
    throw badRequest('sessions.list must be an array, got ' + describe(value.list));
  }
  const list = [];
  for (const item of value.list || []) {
    if (typeof item !== 'string' || !item) {
      throw badRequest('sessions.list items must be non-empty strings, got ' + describe(item));
    }
    list.push(item);
  }
  return { mode, list };
}

function parseHash(value) {
  const hit = HASH_RE.exec(String(value || ''));
  return hit ? Buffer.from(hit[1], 'hex') : null;
}

function hashOf(token) {
  return createHash('sha256').update(String(token), 'utf8').digest();
}

/** 一行 Key 的会话范围；没有 sessions 的旧行按 all 并告警，不合法的行返回 null。 */
function sessionsOfRow(value, logger, id) {
  if (value === undefined || value === null) {
    logger.warn('connect EA2A key entry has no sessions rule, every session is reachable: id=' + id);
    return defaultSessions();
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    logger.warn('connect EA2A key entry skipped: sessions must be an object: id=' + id);
    return null;
  }
  const mode = typeof value.mode === 'string' ? value.mode : '';
  if (EA2A_KEY_MODES.indexOf(mode) < 0) {
    logger.warn('connect EA2A key entry skipped: sessions.mode must be all, allow or deny: id=' + id);
    return null;
  }
  if (value.list !== undefined && !Array.isArray(value.list)) {
    logger.warn('connect EA2A key entry skipped: sessions.list must be an array: id=' + id);
    return null;
  }
  const list = [];
  for (const item of value.list || []) {
    if (typeof item !== 'string' || !item) {
      logger.warn('connect EA2A key entry skipped: sessions.list items must be non-empty strings: id=' + id);
      return null;
    }
    list.push(item);
  }
  return { mode, list };
}

/** 文件的修改时刻与大小；不存在与读不出分开标记。 */
function stampOf(file) {
  try {
    const stat = fs.statSync(file);
    return stat.mtimeMs + ':' + stat.size;
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** 解析文档；不合法时抛错，读失败时调用方保留上一张表。 */
function readTable(file, logger) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      logger.warn('connect EA2A key file not found: ' + file);
      return { doc: { version: 1, keys: [] }, keys: [], stamp: 'missing' };
    }
    throw new Error('connect EA2A key file unreadable: file=' + file
      + ' error=' + String((error && error.message) || error));
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error('connect EA2A key file is not valid JSON: file=' + file);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.keys)) {
    throw new Error('connect EA2A key file must be an object with a keys array: file=' + file
      + ' got=' + describe(doc));
  }
  const keys = [];
  const seen = new Set();
  for (const row of doc.keys) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      logger.warn('connect EA2A key entry skipped: expected an object');
      continue;
    }
    const digest = parseHash(row.hash);
    if (!digest) {
      logger.warn('connect EA2A key entry skipped: hash must be sha256:<64 hex>: id='
        + (typeof row.id === 'string' && row.id ? row.id : '(none)'));
      continue;
    }
    const id = typeof row.id === 'string' && row.id ? row.id : 'ck-' + digest.toString('hex').slice(0, 8);
    if (seen.has(id)) {
      logger.warn('connect EA2A key entry skipped: duplicate id=' + id);
      continue;
    }
    const sessions = sessionsOfRow(row.sessions, logger, id);
    if (!sessions) continue;
    seen.add(id);
    keys.push({
      id,
      name: typeof row.name === 'string' ? row.name : String(row.name === undefined ? '' : row.name),
      digest,
      enabled: row.enabled !== false,
      sessions,
      raw: row,
    });
  }
  return { doc, keys, stamp: stampOf(file) };
}

/** 公开形状：不含摘要与令牌。 */
function publicKeyOf(key) {
  return {
    id: key.id,
    name: key.name,
    enabled: key.enabled,
    sessions: { mode: key.sessions.mode, list: key.sessions.list.slice() },
    createdAt: String((key.raw && key.raw.createdAt) || ''),
    lastUsedAt: String((key.raw && key.raw.lastUsedAt) || ''),
  };
}

function writeTable(file, doc) {
  const text = JSON.stringify(doc, null, 2) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (cleanupError) { /* 临时文件未创建 */ }
    throw error;
  }
}

function loggerOf(logger) {
  const fallback = { info() {}, warn() {} };
  if (!logger || typeof logger !== 'object') return fallback;
  return {
    info(line) { if (typeof logger.info === 'function') logger.info(String(line)); },
    warn(line) { if (typeof logger.warn === 'function') logger.warn(String(line)); },
  };
}

/** 一个文件的 Key 表：进程内按路径共享，引用计数归零时释放。 */
class Ea2aKeyStore {
  constructor(file, logger) {
    this.file = file;
    this.log = loggerOf(logger);
    this.refs = 0;
    const table = readTable(file, this.log);
    this.doc = table.doc;
    this.keys = table.keys;
    this.stamp = table.stamp;
  }

  setLogger(logger) {
    this.log = loggerOf(logger);
  }

  /** 文件指纹变化才重读；重读失败时保留上一张表。 */
  maybeReload() {
    const stamp = stampOf(this.file);
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    try {
      const table = readTable(this.file, this.log);
      this.doc = table.doc;
      this.keys = table.keys;
      this.stamp = table.stamp;
      this.log.info('connect EA2A keys reloaded: keys=' + this.enabledCountOf(this.keys) + ' file=' + this.file);
    } catch (error) {
      this.log.warn('connect EA2A keys not reloaded, keeping the previous table: '
        + String((error && error.message) || error));
    }
  }

  enabledCountOf(keys) {
    return keys.filter((key) => key.enabled).length;
  }

  enabledCount() {
    this.maybeReload();
    return this.enabledCountOf(this.keys);
  }

  saveDoc() {
    writeTable(this.file, this.doc);
    const table = readTable(this.file, this.log);
    this.doc = table.doc;
    this.keys = table.keys;
    this.stamp = table.stamp;
  }

  list() {
    this.maybeReload();
    return this.keys.map(publicKeyOf);
  }

  keyById(id) {
    return this.keys.find((key) => key.id === id) || null;
  }

  /** 新建：令牌返回一次，文件只写摘要。 */
  create(name, sessions) {
    this.maybeReload();
    const displayName = typeof name === 'string' ? name : String(name === undefined || name === null ? '' : name);
    const rule = sessionsOfBody(sessions);
    let token;
    let digest;
    let id;
    let collision;
    do {
      token = 'ck_' + randomBytes(32).toString('base64url');
      digest = hashOf(token);
      id = 'ck-' + digest.toString('hex').slice(0, 8);
      collision = this.keys.some((key) => key.id === id)
        || this.doc.keys.some((row) => row && typeof row === 'object' && row.id === id);
    } while (collision);
    const raw = {
      id,
      name: displayName,
      hash: 'sha256:' + digest.toString('hex'),
      enabled: true,
      createdAt: new Date().toISOString(),
      lastUsedAt: '',
      sessions: rule,
    };
    this.doc.keys.push(raw);
    this.saveDoc();
    this.log.info('connect EA2A key created: id=' + id + ' name=' + (displayName || '-'));
    return { key: publicKeyOf(this.keyById(id)), token };
  }

  /** 改名或改会话范围；只改给出的字段。 */
  update(id, patch) {
    this.maybeReload();
    const key = this.keyById(id);
    if (!key) return null;
    const next = patch && typeof patch === 'object' ? patch : {};
    if (next.name === undefined && next.sessions === undefined) {
      throw badRequest('name or sessions is required');
    }
    if (next.name !== undefined && typeof next.name !== 'string') {
      throw badRequest('name must be a string, got ' + describe(next.name));
    }
    const rule = next.sessions === undefined ? undefined : sessionsOfBody(next.sessions);
    if (next.name !== undefined) key.raw.name = next.name;
    if (rule !== undefined) key.raw.sessions = rule;
    this.saveDoc();
    this.log.info('connect EA2A key updated: id=' + id);
    return publicKeyOf(this.keyById(id));
  }

  setEnabled(id, enabled) {
    this.maybeReload();
    const key = this.keyById(id);
    if (!key) return null;
    key.raw.enabled = enabled === true;
    this.saveDoc();
    this.log.info('connect EA2A key ' + (enabled === true ? 'enabled' : 'disabled') + ': id=' + id);
    return publicKeyOf(this.keyById(id));
  }

  /** 删除该 id 的所有行，避免后面的重复行接管同一标识。 */
  remove(id) {
    this.maybeReload();
    const key = this.keyById(id);
    if (!key) return null;
    this.doc.keys = this.doc.keys.filter((row) => row !== key.raw
      && !(row && typeof row === 'object' && row.id === id));
    this.saveDoc();
    this.log.info('connect EA2A key removed: id=' + id);
    return { id };
  }

  /** Bearer 令牌鉴权；返回 key 或拒绝原因，令牌不进入结果与日志。 */
  authenticate(token) {
    this.maybeReload();
    if (typeof token !== 'string' || !token) return { ok: false, reason: 'invalid' };
    const digest = hashOf(token);
    let matched = null;
    for (const key of this.keys) {
      if (key.digest.length !== digest.length) continue;
      if (timingSafeEqual(key.digest, digest)) matched = key;
    }
    if (!matched) return { ok: false, reason: 'invalid' };
    if (!matched.enabled) return { ok: false, reason: 'disabled', keyId: matched.id };
    return { ok: true, key: matched };
  }

  /** 会话范围：allow 只含 list，deny 排除 list，all 全部允许。 */
  allows(key, sessionId) {
    const rule = key && key.sessions ? key.sessions : defaultSessions();
    if (rule.mode === 'allow') return rule.list.indexOf(sessionId) >= 0;
    if (rule.mode === 'deny') return rule.list.indexOf(sessionId) < 0;
    return true;
  }

  /** 认证通过后更新最近使用时间；调用方把这里的写失败当作告警，不影响请求。 */
  markUsed(id) {
    const key = this.keyById(id);
    if (!key) return false;
    key.raw.lastUsedAt = new Date().toISOString();
    this.saveDoc();
    return true;
  }
}

const registry = new Map();

/** 按文件路径取得进程内共享的 Key 表，并用引用计数管理生命周期。 */
export function acquireKeyStore(file, logger) {
  const absolute = path.resolve(file);
  let store = registry.get(absolute);
  if (!store) {
    store = new Ea2aKeyStore(absolute, logger);
    registry.set(absolute, store);
  } else {
    store.setLogger(logger);
  }
  store.refs += 1;
  let released = false;
  return {
    store,
    release() {
      if (released) return;
      released = true;
      store.refs -= 1;
      if (store.refs <= 0 && registry.get(absolute) === store) registry.delete(absolute);
    },
  };
}
