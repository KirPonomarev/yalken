import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { TextDecoder, promisify } from 'node:util';
import { createGunzip } from 'node:zlib';

const APP = 'Yalken.app';
const INDEX = 'APP-TRANSFER.json';
const LIMIT = {
  compressed: 768 * 1024 ** 2, expanded: 1536 * 1024 ** 2, file: 512 * 1024 ** 2,
  metadata: 2 * 1024 ** 2, metadataTotal: 32 * 1024 ** 2, roles: 10_000,
  tarTime: 90_000, overallTime: 300_000,
};
const COMMAND = {
  git: '/usr/bin/git', tar: '/usr/bin/tar', xattr: '/usr/bin/xattr', stat: '/usr/bin/stat',
  ls: '/bin/ls', df: '/bin/df', plutil: '/usr/bin/plutil', ps: '/bin/ps', diskutil: '/usr/sbin/diskutil',
};
const TAR_OPTIONS = ['--mac-metadata', '--xattrs', '--acls', '--fflags'];
const CHILD_ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };
const APPLE_XATTRS = new Set([
  'com.apple.FinderInfo', 'com.apple.ResourceFork', 'com.apple.TextEncoding',
  'com.apple.provenance', 'com.apple.quarantine', 'com.apple.macl',
]);
const OS_MANAGED = new Set(['com.apple.provenance', 'com.apple.macl']);
const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sha = data => createHash('sha256').update(data).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value) + '\n');

const PLIST_OUTER_ROLES = new Map([
  ['Contents/Info.plist', ['APP_ROOT', 'SUPPLIER_ROOT']],
  ['Contents/Frameworks/Yalken Helper.app/Contents/Info.plist', ['APP_HELPER_DEFAULT', 'SUPPLIER_HELPER_DEFAULT']],
  ['Contents/Frameworks/Yalken Helper (Renderer).app/Contents/Info.plist', ['APP_HELPER_RENDERER', 'SUPPLIER_HELPER_RENDERER']],
  ['Contents/Frameworks/Yalken Helper (Plugin).app/Contents/Info.plist', ['APP_HELPER_PLUGIN', 'SUPPLIER_HELPER_PLUGIN']],
  ['Contents/Frameworks/Yalken Helper (GPU).app/Contents/Info.plist', ['APP_HELPER_GPU', 'SUPPLIER_HELPER_GPU']],
]);
const PLIST_ROLES = new Set(['PACKED_ASAR_APP_ROOT', ...[...PLIST_OUTER_ROLES.values()].flat()]);
const PLIST_STAGES = new Set(['COMMAND_REJECTED', 'COMMAND_STDERR', 'UTF8_DECODE', 'JSON_PARSE', 'SEMANTIC']);
const PLIST_CHECKS = new Set([
  'APP_EXECUTABLE', 'APP_ROOT_IDENTITY', 'APP_HELPER_IDENTITY_PREFIX',
  'SUPPLIER_EXECUTABLE_TYPE', 'SUPPLIER_EXECUTABLE_PREFIX', 'APP_SHORT_VERSION',
  'APP_ATS_ARBITRARY_LOADS', 'APP_ATS_LOCAL_NETWORKING',
]);

const SUPPLIER_HELPER_OMISSIONS = new Map([
  ['SUPPLIER_HELPER_DEFAULT', {
    path: 'Contents/Frameworks/Electron Helper.app/Contents/Info.plist',
    sha256: 'c1d0a91da16b4ea637fc10bcc3218cd2769cd43ba1190be028d9859d3987e873',
  }],
  ['SUPPLIER_HELPER_RENDERER', {
    path: 'Contents/Frameworks/Electron Helper (Renderer).app/Contents/Info.plist',
    sha256: '33cb04a5fbb8cea228504c81abaa224b16e8ac1770c1620df49b2e791104238a',
  }],
  ['SUPPLIER_HELPER_PLUGIN', {
    path: 'Contents/Frameworks/Electron Helper (Plugin).app/Contents/Info.plist',
    sha256: '345d730254acfadbf6db99d84c2bd82442ed69d13648169d1da6aefbc188bd2c',
  }],
  ['SUPPLIER_HELPER_GPU', {
    path: 'Contents/Frameworks/Electron Helper (GPU).app/Contents/Info.plist',
    sha256: '5d5f4b055c19317ade0399989ce99a210a7b471a9cb6aa72a19c7a84f0aac27d',
  }],
]);

const STOCK_UNPACKED_PRODUCER = new Map([
  ['.github/workflows/product.yml', 'b14635f9586948b2a065fe94ea39fe6c701357a1857db3b5d6a88e39aea8b29c'],
  ['package.json', '602981807a1a8d8bebbcbe28ae600007a9969be74dcb8a8c300820ec715f0e63'],
  ['package-lock.json', '92b72220ac047d89def4ea8356edfc9462bf58bcae967bd7a82d763100396428'],
  ['scripts/electron-download-config.cjs', '75347c0f003529acef299f07eee7ac03007666576d4e3b0133e719379ecbdc7a'],
]);

const STOCK_EMPTY_LOCALE_ROLES = new Set([
  'af', 'am', 'ar', 'bg', 'bn', 'ca', 'cs', 'da', 'de',
  'el', 'en', 'en_GB', 'es', 'es_419', 'et', 'fa', 'fi', 'fil',
  'fr', 'gu', 'he', 'hi', 'hr', 'hu', 'id', 'it', 'ja',
  'kn', 'ko', 'lt', 'lv', 'ml', 'mr', 'ms', 'nb', 'nl',
  'pl', 'pt_BR', 'pt_PT', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv',
  'sw', 'ta', 'te', 'th', 'tr', 'uk', 'ur', 'vi', 'zh_CN',
  'zh_TW',
].map(locale => APP + '/Contents/Resources/' + locale + '.lproj'));

class TransferError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireThat(condition, code) {
  if (!condition) throw new TransferError(code);
}

function decode(data, code) {
  try {
    return utf8.decode(data);
  } catch {
    throw new TransferError(code);
  }
}

function parseJson(data, code, failure) {
  let stage = 'UTF8_DECODE';
  try {
    const text = decode(data, code);
    stage = 'JSON_PARSE';
    return JSON.parse(text);
  } catch {
    throw failure ? failure(stage) : new TransferError(code);
  }
}

async function command(program, args, code, limit = LIMIT.metadata, failure) {
  let stage = 'COMMAND_REJECTED';
  try {
    const { stdout, stderr } = await exec(program, args, {
      env: CHILD_ENV, encoding: 'buffer', timeout: 10_000, maxBuffer: limit,
    });
    const quiet = !stderr.length;
    stage = 'COMMAND_STDERR';
    requireThat(quiet, code);
    return stdout;
  } catch {
    throw failure ? failure(stage) : new TransferError(code);
  }
}

function plistFailure(role, stage, check) {
  const error = new TransferError('COMPOSITION_PLIST');
  error.plistWitness = { role, stage, check };
  return error;
}

function checkPlist(condition, role, check) {
  if (!condition) throw plistFailure(role, 'SEMANTIC', check);
}

function identity(s) {
  return [s.dev, s.ino, s.uid, s.gid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

async function physicalDirectory(folder, code) {
  requireThat(path.isAbsolute(folder) && await realpath(folder) === folder, code);
  const s = await lstat(folder, { bigint: true });
  requireThat(s.isDirectory(), code);
  return s;
}

async function openFile(name, code) {
  const handle = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const seen = await handle.stat({ bigint: true });
    requireThat(seen.isFile() && seen.nlink === 1n && seen.size <= BigInt(LIMIT.file), code);
    return { handle, seen, size: Number(seen.size) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readFile(name, max, code) {
  const { handle, seen, size } = await openFile(name, code);
  try {
    requireThat(size <= max, code);
    const data = await readSized(handle, size, code);
    requireThat(identity(await handle.stat({ bigint: true })) === identity(seen), code);
    return data;
  } finally {
    await handle.close();
  }
}

async function readSized(handle, size, code) {
  const data = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    const { bytesRead } = await handle.read(data, at, Math.min(65_536, size - at), at);
    requireThat(bytesRead > 0, code);
    at += bytesRead;
  }
  return data;
}

async function fileDigest(name, previous, code) {
  const { handle, seen, size } = await openFile(name, code);
  try {
    requireThat(!previous || identity(previous) === identity(seen), code);
    const digest = createHash('sha256');
    let count = 0;
    if (size) {
      for await (const chunk of createReadStream(null, { fd: handle.fd, autoClose: false, start: 0, end: size - 1 })) {
        count += chunk.length;
        requireThat(count <= size, code);
        digest.update(chunk);
      }
    }
    requireThat(count === size && identity(await handle.stat({ bigint: true })) === identity(seen), code);
    return digest.digest('hex');
  } finally {
    await handle.close();
  }
}

function logicalPath(name, code, allowSidecar = false) {
  requireThat(typeof name === 'string' && name.length <= 2048 &&
    !/[\\\x00-\x1f\x7f]/u.test(name) &&
    name.split('/').every(bit => bit && bit !== '.' && bit !== '..' && (allowSidecar || !bit.startsWith('._'))), code);
  return name;
}

async function nativeMetadata(file, s) {
  const flags = decode(await command(COMMAND.stat, ['-f', '%Sf', file], 'SOURCE_METADATA'), 'SOURCE_METADATA').trim();
  requireThat(flags === '-' || /^[a-z][a-z,]*$/.test(flags), 'SOURCE_METADATA');
  const acl = decode(await command(COMMAND.ls, ['-lde', file], 'SOURCE_METADATA'), 'SOURCE_METADATA').trimEnd().split('\n').slice(1);
  // This stock diagnostic package has no ACL policy of its own. Unknown ACLs require a source-backed rule.
  requireThat(acl.length === 0, 'SOURCE_ACL_UNQUALIFIED');
  const names = decode(await command(COMMAND.xattr, ['-s', file], 'SOURCE_METADATA'), 'SOURCE_METADATA').trim().split('\n').filter(Boolean).sort();
  const xattrs = {};
  for (const name of names) {
    requireThat(APPLE_XATTRS.has(name) && !Object.hasOwn(xattrs, name), 'SOURCE_XATTR_UNQUALIFIED');
    const raw = decode(await command(COMMAND.xattr, ['-spx', name, file], 'SOURCE_METADATA'), 'SOURCE_METADATA').replace(/\s/g, '');
    requireThat(/^(?:[A-Fa-f0-9]{2})*$/.test(raw), 'SOURCE_METADATA');
    const value = Buffer.from(raw, 'hex');
    xattrs[name] = { bytes: value.length, sha256: sha(value) };
  }
  requireThat(identity(await lstat(file, { bigint: true })) === identity(s), 'SOURCE_DRIFT');
  return { flags, xattrs };
}

async function inventory(root, rootName, uid, deadline) {
  const rows = new Map(), collision = new Set();
  let total = 0, metadata = 0;
  const device = (await physicalDirectory(root, 'SOURCE_DIRECTORY')).dev;
  async function visit(file, relative) {
    const s = await lstat(file, { bigint: true });
    const kind = s.isDirectory() ? 'directory' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : null;
    const folded = relative.normalize('NFC').toLowerCase();
    requireThat(Date.now() < deadline && rows.size < LIMIT.roles && logicalPath(relative, 'SOURCE_PATH') &&
      !collision.has(folded) && kind && s.dev === device && s.uid === uid &&
      (s.mode & 0o7000n) === 0n && (kind === 'directory' || s.nlink === 1n), 'SOURCE_ROLE');
    collision.add(folded);
    const m = await nativeMetadata(file, s);
    const row = {
      path: relative, kind, mode: Number(s.mode & 0o777n), mtimeNs: s.mtimeNs.toString(), flags: m.flags,
      xattrs: m.xattrs, native: { identity: identity(s), dev: s.dev.toString(), ino: s.ino.toString(),
        uid: Number(s.uid), gid: Number(s.gid), birth: s.birthtimeNs.toString(), ctime: s.ctimeNs.toString(),
        atime: s.atimeNs.toString() },
    };
    metadata += Object.values(row.xattrs).reduce((sum, item) => sum + item.bytes, 0);
    requireThat(metadata <= LIMIT.metadataTotal, 'SOURCE_METADATA');
    rows.set(relative, row);
    if (kind === 'directory') {
      requireThat(await realpath(file) === file, 'SOURCE_DIRECTORY');
      for (const child of (await readdir(file)).sort()) await visit(path.join(file, child), relative + '/' + child);
    } else if (kind === 'symlink') {
      row.target = await readlink(file);
    } else {
      row.bytes = Number(s.size);
      total += row.bytes;
      requireThat(Number.isSafeInteger(row.bytes) && row.bytes <= LIMIT.file && total <= LIMIT.expanded, 'SOURCE_LIMIT');
      row.sha256 = await fileDigest(file, s, 'SOURCE_FILE');
    }
    requireThat(identity(await lstat(file, { bigint: true })) === identity(s), 'SOURCE_DRIFT');
  }
  await visit(root, rootName);
  for (const row of rows.values()) {
    if (row.kind !== 'symlink') continue;
    const parts = row.path.split('/');
    parts.pop();
    let pending = row.target.split('/');
    let hops = 0;
    while (pending.length) {
      const component = pending.shift();
      requireThat(component && !/[\\\x00-\x1f\x7f]/u.test(component), 'LINK_TARGET');
      if (component === '.') continue;
      if (component === '..') {
        requireThat(parts.length > 1, 'LINK_ESCAPE');
        parts.pop();
        continue;
      }
      parts.push(component);
      const target = rows.get(parts.join('/'));
      requireThat(target, 'LINK_TARGET');
      if (target.kind === 'symlink') {
        requireThat(++hops <= 32, 'LINK_CYCLE');
        parts.pop();
        pending = target.target.split('/').concat(pending);
      } else {
        requireThat(!pending.length || target.kind === 'directory', 'LINK_TARGET');
      }
    }
  }
  return rows;
}

function portable(row) {
  const { native, xattrs, ...role } = row;
  return { ...role, xattrs: Object.fromEntries(Object.entries(xattrs).filter(([name]) => !OS_MANAGED.has(name))) };
}

function compareInventories(a, b, sameSource = false) {
  requireThat(a.size === b.size, 'READBACK_ROLE_COUNT');
  const nativeChanges = { inode: 0, birth: 0, ctime: 0, atime: 0, owner: 0, osXattrs: 0 };
  for (const [name, before] of a) {
    const after = b.get(name);
    requireThat(after && bytes(portable(before)).equals(bytes(portable(after))), 'READBACK_ROLE_MISMATCH');
    if (sameSource) {
      requireThat(before.native.identity === after.native.identity &&
        bytes(before.xattrs).equals(bytes(after.xattrs)), 'SOURCE_DRIFT');
    }
    for (const field of ['birth', 'ctime', 'atime']) {
      if (before.native[field] !== after.native[field]) nativeChanges[field]++;
    }
    if (before.native.uid !== after.native.uid || before.native.gid !== after.native.gid) nativeChanges.owner++;
    if (before.native.dev !== after.native.dev || before.native.ino !== after.native.ino) nativeChanges.inode++;
    if (!bytes(before.xattrs).equals(bytes(after.xattrs))) nativeChanges.osXattrs++;
  }
  return nativeChanges;
}

function tarText(data, code) {
  const end = data.indexOf(0);
  requireThat(end < 0 || data.subarray(end).every(byte => byte === 0), code);
  return decode(end < 0 ? data : data.subarray(0, end), code);
}

function tarNumber(data) {
  const field = /^ *([0-7]+)[\0 ]*$/.exec(data.toString('latin1'));
  requireThat(field, 'ARCHIVE_NUMBER');
  const number = Number.parseInt(field[1], 8);
  requireThat(Number.isSafeInteger(number), 'ARCHIVE_NUMBER');
  return number;
}

function tarHeader(block) {
  requireThat(block.subarray(257, 263).equals(Buffer.from('ustar\0')), 'ARCHIVE_FORMAT');
  const wanted = tarNumber(block.subarray(148, 156));
  const sum = block.reduce((n, octet, i) => n + (i >= 148 && i < 156 ? 32 : octet), 0);
  requireThat(wanted === sum, 'ARCHIVE_CHECKSUM');
  const name = tarText(block.subarray(0, 100), 'ARCHIVE_PATH');
  const prefix = tarText(block.subarray(345, 500), 'ARCHIVE_PATH');
  return {
    name: prefix ? prefix + '/' + name : name,
    type: String.fromCharCode(block[156] || 48),
    target: tarText(block.subarray(157, 257), 'ARCHIVE_LINK'),
    mode: tarNumber(block.subarray(100, 108)), size: tarNumber(block.subarray(124, 136)),
    uid: tarNumber(block.subarray(108, 116)), gid: tarNumber(block.subarray(116, 124)),
    mtime: BigInt(tarNumber(block.subarray(136, 148))) * 1_000_000_000n,
  };
}

function paxRecords(data) {
  const result = new Map();
  let start = 0;
  while (start < data.length) {
    const gap = data.indexOf(32, start);
    requireThat(gap > start && gap <= start + 8, 'ARCHIVE_PAX');
    const count = data.subarray(start, gap).toString('ascii');
    requireThat(/^[1-9][0-9]*$/.test(count), 'ARCHIVE_PAX');
    const end = start + Number(count);
    const equal = data.indexOf(61, gap + 1);
    requireThat(end <= data.length && equal > gap + 1 && equal < end - 1 && data[end - 1] === 10, 'ARCHIVE_PAX');
    const key = decode(data.subarray(gap + 1, equal), 'ARCHIVE_PAX');
    requireThat(!result.has(key) && result.size < 64, 'ARCHIVE_PAX');
    result.set(key, data.subarray(equal + 1, end - 1));
    start = end;
  }
  return result;
}

function paxTime(raw) {
  const m = /^(-?)([0-9]{1,14})(?:\.([0-9]{1,9}))?$/.exec(decode(raw, 'ARCHIVE_METADATA'));
  requireThat(m, 'ARCHIVE_METADATA');
  const ns = BigInt(m[2]) * 1_000_000_000n + BigInt((m[3] || '').padEnd(9, '0'));
  return m[1] ? -ns : ns;
}

function normalizedBase64(raw) {
  const value = raw.toString('ascii');
  requireThat(/^[A-Za-z0-9+/]*={0,2}$/.test(value) && !raw.some(byte => byte > 127), 'ARCHIVE_METADATA');
  const data = Buffer.from(value, 'base64');
  requireThat(data.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, ''), 'ARCHIVE_METADATA');
  return data;
}

function matchesAttribute(row, name, data) {
  const meta = row.xattrs[name];
  requireThat(APPLE_XATTRS.has(name) && meta && meta.bytes === data.length && meta.sha256 === sha(data), 'ARCHIVE_METADATA');
}

function checkPax(pax, row, header, sidecar) {
  let mtime = header.mtime;
  for (const [key, raw] of pax) {
    if (key === 'path' || key === 'linkpath' || key === 'size') continue;
    if (key === 'mtime') {
      mtime = paxTime(raw);
    } else if (['atime', 'ctime', 'LIBARCHIVE.creationtime'].includes(key)) {
      const observed = paxTime(raw);
      if (!sidecar && key !== 'atime') {
        requireThat(observed === BigInt(key === 'ctime' ? row.native.ctime : row.native.birth), 'ARCHIVE_METADATA');
      }
    } else if (!sidecar && key === 'SCHILY.fflags') {
      requireThat(decode(raw, 'ARCHIVE_METADATA') === row.flags, 'ARCHIVE_METADATA');
    } else if (!sidecar && key.startsWith('LIBARCHIVE.xattr.')) {
      matchesAttribute(row, key.slice('LIBARCHIVE.xattr.'.length), normalizedBase64(raw));
    } else if (!sidecar && key.startsWith('SCHILY.xattr.')) {
      matchesAttribute(row, key.slice('SCHILY.xattr.'.length), raw);
    } else {
      throw new TransferError('ARCHIVE_METADATA');
    }
  }
  if (!sidecar) {
    requireThat(header.uid === row.native.uid && header.gid === row.native.gid &&
      header.mode === row.mode && mtime.toString() === row.mtimeNs, 'ARCHIVE_METADATA');
  }
}

function checkAppleDouble(raw, row) {
  requireThat(raw.length >= 82 && raw.readUInt32BE(0) === 0x00051607 &&
    raw.readUInt32BE(4) === 0x00020000 && raw.readUInt16BE(24) === 2, 'ARCHIVE_APPLEDOUBLE');
  const finderEnd = 50 + raw.readUInt32BE(34);
  const fork = raw.readUInt32BE(42);
  const forkSize = raw.readUInt32BE(46);
  requireThat(raw.readUInt32BE(26) === 9 && raw.readUInt32BE(30) === 50 && finderEnd >= 82 &&
    raw.readUInt32BE(38) === 2 && finderEnd === fork && fork + forkSize === raw.length, 'ARCHIVE_APPLEDOUBLE');
  const finder = raw.subarray(50, 82);
  if (finder.some(Boolean) || row.xattrs['com.apple.FinderInfo']) matchesAttribute(row, 'com.apple.FinderInfo', finder);
  if (forkSize) matchesAttribute(row, 'com.apple.ResourceFork', raw.subarray(fork));
  if (finderEnd === 82) return;
  requireThat(finderEnd >= 120 && raw.subarray(82, 84).every(byte => byte === 0) &&
    raw.subarray(84, 88).equals(Buffer.from('ATTR')), 'ARCHIVE_APPLEDOUBLE');
  const end = raw.readUInt32BE(92);
  const dataStart = raw.readUInt32BE(96);
  const dataSize = raw.readUInt32BE(100);
  const entries = raw.readUInt16BE(118);
  requireThat(end === finderEnd && dataStart >= 120 && dataStart + dataSize === end &&
    raw.subarray(104, 118).every(byte => byte === 0) && entries <= APPLE_XATTRS.size, 'ARCHIVE_APPLEDOUBLE');
  let at = 120;
  const names = new Set(), ranges = [];
  for (let i = 0; i < entries; i++) {
    requireThat(at + 11 < dataStart, 'ARCHIVE_APPLEDOUBLE');
    const offset = raw.readUInt32BE(at);
    const length = raw.readUInt32BE(at + 4);
    const size = raw[at + 10];
    const endOfName = at + 11 + size;
    requireThat(raw.readUInt16BE(at + 8) === 0 && size > 1 && endOfName <= dataStart && raw[endOfName - 1] === 0 &&
      offset >= dataStart && offset + length <= end, 'ARCHIVE_APPLEDOUBLE');
    const name = decode(raw.subarray(at + 11, endOfName - 1), 'ARCHIVE_APPLEDOUBLE');
    requireThat(!names.has(name), 'ARCHIVE_APPLEDOUBLE');
    names.add(name);
    matchesAttribute(row, name, raw.subarray(offset, offset + length));
    ranges.push([offset, offset + length]);
    const next = at + Math.ceil((11 + size) / 4) * 4;
    requireThat(raw.subarray(endOfName, next).every(byte => byte === 0), 'ARCHIVE_APPLEDOUBLE');
    at = next;
  }
  requireThat(at <= dataStart && raw.subarray(at, dataStart).every(byte => byte === 0), 'ARCHIVE_APPLEDOUBLE');
  let offset = dataStart;
  for (const [start, finish] of ranges.sort((a, b) => a[0] - b[0])) {
    requireThat(start === offset, 'ARCHIVE_APPLEDOUBLE');
    offset = finish;
  }
  requireThat(offset === end, 'ARCHIVE_APPLEDOUBLE');
}

class TarReader {
  constructor(input) {
    // Let the verifier and its pipeline own Gunzip teardown after readable EOF.
    this.input = input.iterator({ destroyOnReturn: false });
    this.chunk = Buffer.alloc(0);
    this.readBytes = 0;
  }

  async take(size, optional = false) {
    const result = Buffer.alloc(size);
    let at = 0;
    while (at < size) {
      if (!this.chunk.length) {
        const { value, done } = await this.input.next();
        if (done) {
          requireThat(!at && optional, 'ARCHIVE_TRUNCATED');
          return null;
        }
        this.chunk = value;
      }
      const n = Math.min(this.chunk.length, size - at);
      this.chunk.copy(result, at, 0, n);
      this.chunk = this.chunk.subarray(n);
      at += n;
      this.readBytes += n;
      requireThat(this.readBytes <= LIMIT.expanded, 'ARCHIVE_EXPANDED_LIMIT');
    }
    return result;
  }

  async hash(size) {
    const digest = createHash('sha256');
    for (let left = size; left > 0; left -= Math.min(left, 65_536)) {
      digest.update(await this.take(Math.min(left, 65_536)));
    }
    return digest.digest('hex');
  }

  async padding(size) {
    const n = (512 - size % 512) % 512;
    if (n) requireThat((await this.take(n)).every(octet => octet === 0), 'ARCHIVE_PADDING');
  }
}

async function inspectTar(input, rows) {
  const reader = new TarReader(input);
  let pax = null, metadataSize = 0, physicalCount = 0;
  const seen = new Set(), companions = new Set();
  for (;;) {
    const block = await reader.take(512);
    if (block.every(byte => byte === 0)) {
      requireThat(!pax && (await reader.take(512)).every(byte => byte === 0) &&
        await reader.take(1, true) === null, 'ARCHIVE_TRAILER');
      break;
    }
    requireThat(++physicalCount <= LIMIT.roles * 4, 'ARCHIVE_ROLE_LIMIT');
    const header = tarHeader(block);
    if (header.type === 'x') {
      requireThat(!pax && header.size <= LIMIT.metadata && !header.target, 'ARCHIVE_PAX');
      logicalPath(header.name, 'ARCHIVE_PAX_PATH', true);
      metadataSize += header.size;
      requireThat(metadataSize <= LIMIT.metadataTotal, 'ARCHIVE_METADATA_LIMIT');
      pax = paxRecords(await reader.take(header.size));
      await reader.padding(header.size);
      continue;
    }
    const ext = pax || new Map();
    pax = null;
    logicalPath(header.type === '5' && header.name.endsWith('/') ? header.name.slice(0, -1) : header.name, 'ARCHIVE_PATH', true);
    const named = ext.has('path') ? decode(ext.get('path'), 'ARCHIVE_PATH') : header.name;
    const name = logicalPath(header.type === '5' && named.endsWith('/') ? named.slice(0, -1) : named, 'ARCHIVE_PATH', true);
    const target = ext.has('linkpath') ? decode(ext.get('linkpath'), 'ARCHIVE_LINK') : header.target;
    let size = header.size;
    if (ext.has('size')) {
      const exact = decode(ext.get('size'), 'ARCHIVE_SIZE');
      requireThat(/^(0|[1-9][0-9]{0,9})$/.test(exact), 'ARCHIVE_SIZE');
      size = Number(exact);
    }
    requireThat(size <= LIMIT.file, 'ARCHIVE_SIZE');
    const base = path.posix.basename(name);
    if (base.startsWith('._')) {
      const owner = name.slice(0, name.length - base.length) + base.slice(2);
      const row = rows.get(owner);
      requireThat(row && !companions.has(name) && header.type === '0' && !target &&
        (header.mode & 0o7000) === 0 && size <= LIMIT.metadata, 'ARCHIVE_COMPANION');
      metadataSize += size;
      requireThat(metadataSize <= LIMIT.metadataTotal, 'ARCHIVE_METADATA_LIMIT');
      checkPax(ext, row, header, true);
      checkAppleDouble(await reader.take(size), row);
      companions.add(name);
    } else {
      const row = rows.get(name);
      requireThat(row && !seen.has(name), 'ARCHIVE_ROLE');
      const type = row.kind === 'directory' ? '5' : row.kind === 'symlink' ? '2' : '0';
      requireThat(header.type === type && target === (row.target || '') && size === (row.bytes || 0), 'ARCHIVE_ROLE');
      checkPax(ext, row, header, false);
      if (row.kind === 'file') requireThat(await reader.hash(size) === row.sha256, 'ARCHIVE_FILE_BYTES');
      seen.add(name);
    }
    await reader.padding(size);
  }
  requireThat(seen.size === rows.size, 'ARCHIVE_MISSING_ROLE');
  return { members: seen.size, metadataCompanions: companions.size };
}

function boundedStream(maximum, code, digest) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      total += chunk.length;
      if (total > maximum) return done(new TransferError(code));
      if (digest) digest.update(chunk);
      done(null, chunk);
    },
  });
}

function deadlineSignal(deadline, ceiling = LIMIT.tarTime) {
  const available = Math.min(ceiling, deadline - Date.now());
  requireThat(available > 0, 'TIME_LIMIT');
  return AbortSignal.timeout(available);
}

async function archiveCommand(args, source, target, deadline) {
  const signal = deadlineSignal(deadline);
  const child = spawn(COMMAND.tar, args, {
    env: CHILD_ENV, signal, stdio: [source ? 'pipe' : 'ignore', target ? 'pipe' : 'ignore', 'pipe'],
  });
  const result = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', (status, sig) => resolve(status === 0 && sig === null));
  });
  let diagnostics = 0;
  child.stderr.on('data', chunk => {
    diagnostics += chunk.length;
    if (diagnostics > 65_536) child.kill();
  });
  try {
    if (source) await pipeline(source, child.stdin, { signal });
    if (target) await pipeline(child.stdout, target, { signal });
    requireThat(await result && diagnostics === 0, 'ARCHIVER_FAILED');
  } catch (error) {
    child.kill();
    await result;
    if (error instanceof TransferError) throw error;
    throw new TransferError(signal.aborted ? 'TIME_LIMIT' : 'ARCHIVER_FAILED');
  }
}

const archiveVerificationReceipts = new WeakMap();
const ARCHIVE_READ_CODES = new Set(['EACCES', 'EBADF', 'EINTR', 'EINVAL', 'EIO', 'EISDIR', 'ENOENT', 'ENXIO', 'EPERM', 'ESPIPE', 'ESTALE']);
const ARCHIVE_INFLATE_CODES = new Set(['Z_BUF_ERROR', 'Z_DATA_ERROR', 'Z_MEM_ERROR', 'Z_NEED_DICT', 'Z_STREAM_ERROR', 'Z_VERSION_ERROR']);
const ARCHIVE_PIPELINE_CODES = new Set(['ABORT_ERR', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE']);
const ARCHIVE_TAR_CODES = new Set([
  'ARCHIVE_APPLEDOUBLE', 'ARCHIVE_CHECKSUM', 'ARCHIVE_COMPANION', 'ARCHIVE_EXPANDED_LIMIT', 'ARCHIVE_FILE_BYTES',
  'ARCHIVE_FORMAT', 'ARCHIVE_LINK', 'ARCHIVE_METADATA', 'ARCHIVE_METADATA_LIMIT', 'ARCHIVE_MISSING_ROLE',
  'ARCHIVE_NUMBER', 'ARCHIVE_PADDING', 'ARCHIVE_PATH', 'ARCHIVE_PAX', 'ARCHIVE_PAX_PATH',
  'ARCHIVE_ROLE', 'ARCHIVE_ROLE_LIMIT', 'ARCHIVE_SIZE', 'ARCHIVE_TRAILER', 'ARCHIVE_TRUNCATED',
]);

function archiveErrorField(error, field) {
  if (!error || typeof error !== 'object') return undefined;
  try { return Object.getOwnPropertyDescriptor(error, field)?.value; }
  catch { return undefined; }
}

function archiveNativeCode(error) {
  const code = archiveErrorField(error, 'code');
  return ARCHIVE_READ_CODES.has(code) || ARCHIVE_INFLATE_CODES.has(code) || ARCHIVE_PIPELINE_CODES.has(code) ? code : 'UNKNOWN';
}

function archiveFailureOrigin(error, branch, role, nativeCode, aborted) {
  if (role === 'INPUT' && ARCHIVE_READ_CODES.has(nativeCode) && archiveErrorField(error, 'syscall') === 'read') return 'INPUT_READ';
  if (role === 'GUNZIP' && ARCHIVE_INFLATE_CODES.has(nativeCode) && Number.isInteger(archiveErrorField(error, 'errno'))) return 'INFLATE';
  if (aborted && nativeCode === 'ABORT_ERR') return 'DEADLINE';
  try { if (!(error instanceof TransferError)) return 'UNKNOWN'; }
  catch { return 'UNKNOWN'; }
  const typedCode = archiveErrorField(error, 'code');
  if (role === 'COMPRESSED_BOUND' && typedCode === 'ARCHIVE_COMPRESSED_LIMIT') return 'COMPRESSED_BOUND';
  if (branch === 'TAR_READER' && ARCHIVE_TAR_CODES.has(typedCode)) return 'TAR_INSPECTION';
  if (branch === 'VERIFY_DIGEST' && typedCode === 'ARCHIVE_DRIFT') return 'DIGEST_CHECK';
  return 'UNKNOWN';
}

function observeArchiveBoundary(input, bounded, gzip, onStreamError) {
  const limit = 32;
  const errorIds = new WeakMap();
  let ordinal = 0, capped = false, errorOrdinal = 0;
  let tar = 'UNOBSERVED', delivery = 'UNOBSERVED', caught, localDestroy;
  const next = () => {
    if (ordinal < limit) return ++ordinal;
    capped = true;
    return 'CAPPED';
  };
  const errorId = error => {
    if (!error || typeof error !== 'object') return 'UNKNOWN';
    if (!errorIds.has(error)) errorIds.set(error, ++errorOrdinal);
    return errorIds.get(error);
  };
  const flag = value => typeof value === 'boolean' ? value : 'UNKNOWN';
  const roles = [
    { role: 'INPUT', stream: input, writable: false },
    { role: 'COMPRESSED_BOUND', stream: bounded, writable: true },
    { role: 'GUNZIP', stream: gzip, writable: true },
  ];
  for (const observation of roles) {
    const { stream, role, writable } = observation;
    observation.startedOpen = stream.readableEnded === false && (!writable || stream.writableFinished === false)
      && stream.destroyed === false && stream.closed === false && stream.errored === null;
    observation.events = {};
    observation.repeated = new Set();
    const observe = (event, details) => {
      const observed = next();
      if (observation.events[event]) observation.repeated.add(event);
      else observation.events[event] = { ordinal: observed, ...(observed === 'CAPPED' ? undefined : details?.()) };
    };
    stream.on('end', () => observe('end'));
    if (writable) stream.on('finish', () => observe('finish'));
    stream.on('close', () => observe('close', () => {
      const error = stream.errored;
      return {
        readableEnded: flag(stream.readableEnded),
        writableFinished: writable ? flag(stream.writableFinished) : 'NOT_APPLICABLE',
        destroyed: flag(stream.destroyed), closed: flag(stream.closed), errorClass: error === null ? 'NONE' : errorId(error),
      };
    }));
    stream.once('error', error => {
      onStreamError(role, error);
      observe('error', () => ({ errorClass: errorId(error) }));
    });
  }
  const settlement = (outcome, error) => ({
    ordinal: next(), outcome, errorClass: outcome === 'FULFILLED' ? 'NONE' : errorId(error),
  });
  return {
    tar(outcome, error) { tar = settlement(outcome, error); },
    delivery(outcome, error) { delivery = settlement(outcome, error); },
    caught(error) { caught = { ordinal: next(), errorClass: errorId(error) }; },
    localDestroy() { localDestroy = next(); },
    receipt() {
      const streams = roles.map(({ role, writable, startedOpen, events, repeated }) => {
        const close = events.close;
        // An unset flag at the actual native close proves absence through that boundary.
        const complete = startedOpen && Number.isInteger(close?.ordinal) && !repeated.has('close')
          && close.destroyed === true && close.closed === true;
        const event = (name, absentAtClose, presentAtClose) => {
          const entry = events[name];
          if (entry?.ordinal === 'CAPPED') return 'CAPPED';
          if (entry) {
            const inconsistent = complete && (entry.ordinal > close.ordinal || absentAtClose);
            return repeated.has(name) || inconsistent ? { ...entry, observation: 'AMBIGUOUS' } : entry;
          }
          if (capped) return 'CAPPED';
          if (complete && absentAtClose) return 'ABSENT';
          return complete && presentAtClose ? 'AMBIGUOUS' : 'UNOBSERVED';
        };
        return {
          role, startedOpen,
          end: event('end', close?.readableEnded === false, close?.readableEnded === true),
          finish: writable ? event('finish', close?.writableFinished === false, close?.writableFinished === true) : 'NOT_APPLICABLE',
          close: event('close'),
          error: event('error', close?.errorClass === 'NONE', Number.isInteger(close?.errorClass)),
        };
      });
      let firstIncompleteClose = 'UNKNOWN';
      // Callback order reports a boundary, and cannot attribute the original failure.
      if (!capped && delivery.outcome === 'REJECTED' && streams.every(stream => stream.startedOpen)) {
        const cutoff = Math.min(delivery.ordinal, localDestroy);
        const prior = streams.filter(stream => stream.close.ordinal < cutoff).sort((a, b) => a.close.ordinal - b.close.ordinal);
        const ambiguous = event => event === 'AMBIGUOUS' || event.observation === 'AMBIGUOUS';
        for (const { role, close, end, finish } of prior) {
          if (close.observation || close.closed !== true || close.destroyed !== true
            || close.readableEnded === 'UNKNOWN' || close.writableFinished === 'UNKNOWN'
            || ambiguous(end) || ambiguous(finish)) break;
          const read = close.readableEnded === false;
          const write = close.writableFinished === false;
          if (read || write) {
            firstIncompleteClose = { role, ordinal: close.ordinal, side: read && write ? 'BOTH' : read ? 'READABLE' : 'WRITABLE' };
            break;
          }
        }
      }
      return { capped, tar, delivery, caught, localDestroy, streams, firstIncompleteClose };
    },
  };
}

async function verifyArchive(file, size, expectedDigest, rows, deadline) {
  const signal = deadlineSignal(deadline);
  const digest = createHash('sha256');
  const input = createReadStream(null, { fd: file.fd, autoClose: false, start: 0, end: size - 1 });
  const gzip = createGunzip();
  const bounded = boundedStream(LIMIT.compressed, 'ARCHIVE_COMPRESSED_LIMIT', digest);
  const streamErrors = [], rejections = [];
  let afterDestroy = false, upstreamClosedEarly = false, localGunzipClose = false, deliveryComplete = false;
  const boundary = observeArchiveBoundary(input, bounded, gzip, (role, error) => streamErrors.push({ role, error }));
  input.once('close', () => { upstreamClosedEarly ||= !input.readableEnded; });
  bounded.once('close', () => { upstreamClosedEarly ||= !bounded.readableEnded || !bounded.writableFinished; });
  gzip.once('close', () => {
    // An upstream destroy can already be in progress while its close is still pending.
    localGunzipClose = afterDestroy && !signal.aborted && !upstreamClosedEarly && streamErrors.length === 0
      && (!input.destroyed || input.readableEnded)
      && (!bounded.destroyed || (bounded.readableEnded && bounded.writableFinished))
      && (!gzip.writableFinished || !bounded.readableEnded);
  });
  const reading = inspectTar(gzip, rows);
  const delivery = pipeline(input, bounded, gzip, { signal });
  void reading.then(() => boundary.tar('FULFILLED'), error => {
    rejections.push({ branch: 'TAR_READER', error, afterDestroy, aborted: signal.aborted });
    boundary.tar('REJECTED', error);
  });
  void delivery.then(() => boundary.delivery('FULFILLED'), error => {
    rejections.push({ branch: 'DELIVERY_PIPELINE', error, afterDestroy, aborted: signal.aborted, localGunzipClose });
    boundary.delivery('REJECTED', error);
  });
  try {
    const [result] = await Promise.all([reading, delivery]);
    deliveryComplete = true;
    requireThat(digest.digest('hex') === expectedDigest, 'ARCHIVE_DRIFT');
    return result;
  } catch (error) {
    boundary.caught(error);
    const observed = rejections.find(rejection => Object.is(rejection.error, error));
    const branch = observed?.branch ?? (deliveryComplete ? 'VERIFY_DIGEST' : 'UNKNOWN');
    const role = streamErrors.find(item => Object.is(item.error, error))?.role ?? 'UNKNOWN';
    const nativeCode = archiveNativeCode(error);
    const origin = archiveFailureOrigin(error, branch, role, nativeCode, observed?.aborted === true);
    const initiatedClose = !gzip.destroyed;
    afterDestroy = true;
    boundary.localDestroy();
    gzip.destroy();
    await Promise.allSettled([reading, delivery]);
    const selected = error instanceof TransferError ? error : new TransferError(signal.aborted ? 'TIME_LIMIT' : 'ARCHIVE_GZIP');
    const other = observed && rejections.find(rejection => rejection !== observed);
    let secondary = { relation: rejections.length && !observed ? 'UNKNOWN' : 'NONE', branch: 'UNKNOWN', timing: 'UNKNOWN', nativeCode: 'UNKNOWN' };
    if (other) {
      const code = archiveNativeCode(other.error);
      const same = error && typeof error === 'object' && other.error === error;
      const teardown = other.afterDestroy && initiatedClose && other.localGunzipClose && !other.aborted
        && other.branch === 'DELIVERY_PIPELINE' && code === 'ERR_STREAM_PREMATURE_CLOSE';
      const distinct = !other.afterDestroy && error && other.error
        && typeof error === 'object' && typeof other.error === 'object';
      secondary = { relation: same ? 'SAME' : teardown ? 'TEARDOWN' : distinct ? 'DISTINCT' : 'UNKNOWN',
        branch: other.branch, timing: other.afterDestroy ? 'AFTER_DESTROY' : 'BEFORE_DESTROY', nativeCode: code };
    }
    archiveVerificationReceipts.set(selected, { first: { branch, role, origin, nativeCode }, secondary, boundary: boundary.receipt() });
    throw selected;
  }
}

async function apfs(folder, expectedUid) {
  const s = await physicalDirectory(folder, 'HOLDER_PATH');
  const mount = decode(await command(COMMAND.df, ['-P', folder], 'HOLDER_FORMAT'), 'HOLDER_FORMAT').trimEnd().split('\n');
  const volume = /^\/dev\/(disk[0-9]+(?:s[0-9]+)+)\s/.exec(mount[1] || '');
  requireThat(s.uid === expectedUid && mount.length === 2 && volume, 'HOLDER_FORMAT');
  const disk = decode(await command(COMMAND.diskutil, ['info', '-plist', '/dev/' + volume[1]], 'HOLDER_FORMAT'), 'HOLDER_FORMAT');
  requireThat(/<key>FilesystemType<\/key>\s*<string>apfs<\/string>/.test(disk), 'HOLDER_FORMAT');
  return s;
}

async function makeHolder(parent) {
  // The runner temp directory is owned by the job user. The local synthetic proof uses the sticky /private/tmp.
  const owner = await physicalDirectory(parent, 'HOLDER_PATH');
  requireThat(owner.uid === BigInt(process.getuid()) ||
    (parent === '/private/tmp' && owner.uid === 0n && (owner.mode & 0o1000n) !== 0n), 'HOLDER_OWNER');
  const root = await mkdtemp(path.join(parent, 'yalken-app-readback-'));
  const current = await apfs(root, BigInt(process.getuid()));
  requireThat((current.mode & 0o777n) === 0o700n && current.dev === owner.dev, 'HOLDER_MODE');
  return root;
}

async function assertClosed(app) {
  const rows = decode(await command(COMMAND.ps, ['-ax', '-o', 'comm='], 'APP_ACTOR_UNKNOWN'), 'APP_ACTOR_UNKNOWN');
  requireThat(!rows.split('\n').some(row => {
    const executable = row.trim();
    return executable.includes(app + '/') ||
      /^Yalken(?: Helper(?: \([A-Za-z]+\))?)?$/.test(path.basename(executable));
  }), 'APP_ACTOR_PRESENT');
}

// Reuse the stock physical and actor checks without opening an archive or starting an App.
export async function inspectClosedProductApp(app, deadline) {
  const uid = BigInt(process.getuid());
  await assertClosed(app);
  await apfs(app, uid);
  const rows = await inventory(app, APP, uid, deadline);
  await assertClosed(app);
  requireThat(Date.now() < deadline, 'TIME_LIMIT');
  const executable = rowFor(rows, 'Contents/MacOS/Yalken', 'file');
  const asar = rowFor(rows, ASAR, 'file');
  requireThat(executable.mode & 0o111 && executable.bytes > 0 && asar.bytes > 0, 'PRODUCT_APP_ROLES');
  // Reading the bundle can change atime. All identity, bytes, flags and xattrs stay bound.
  const stable = [...rows.values()].map(({ native: { atime, ...native }, ...role }) => ({ ...role, native }));
  const physical = ({ native }) => native.dev + ':' + native.ino;
  return {
    roles: rows.size, inventory: sha(bytes(stable)), appId: physical(rows.get(APP)),
    asar: asar.sha256, asarId: physical(asar), executable: executable.sha256, executableId: physical(executable),
  };
}

async function fileRole(file, name) {
  const state = await lstat(file, { bigint: true });
  const meta = await nativeMetadata(file, state);
  requireThat(state.isFile() && state.uid === BigInt(process.getuid()) && state.nlink === 1n, 'INDEX_ROLE');
  return {
    path: name, kind: 'file', mode: Number(state.mode & 0o777n), mtimeNs: state.mtimeNs.toString(), flags: meta.flags,
    xattrs: meta.xattrs, native: {
      identity: identity(state), dev: state.dev.toString(), ino: state.ino.toString(),
      uid: Number(state.uid), gid: Number(state.gid), ctime: state.ctimeNs.toString(),
      birth: state.birthtimeNs.toString(), atime: state.atimeNs.toString(),
    },
    bytes: Number(state.size), sha256: await fileDigest(file, state, 'INDEX_BYTES'),
  };
}

async function transfer(app, root, binding, checkComposition, deadline, checkCases) {
  const uid = BigInt(process.getuid());
  const before = await inventory(app, APP, uid, deadline);
  await assertClosed(app);
  const composition = await checkComposition(before);
  const manifestDir = path.join(root, 'manifest');
  const restored = path.join(root, 'restored');
  await mkdir(manifestDir, { mode: 0o700 });
  await mkdir(restored, { mode: 0o700 });
  const holder = await apfs(root, uid);
  await apfs(manifestDir, uid);
  const restoreRole = await apfs(restored, uid);
  requireThat(restoreRole.dev === holder.dev && !(await readdir(restored)).length, 'RESTORE_HOLDER');
  const manifestPath = path.join(manifestDir, INDEX);
  const manifest = bytes({
    schema: 1, ...binding, members: [...before.values()].map(portable),
  });
  const manifestFd = await open(manifestPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    requireThat(manifest.length <= LIMIT.metadata, 'INDEX_LIMIT');
    await manifestFd.writeFile(manifest);
    await manifestFd.sync();
  } finally {
    await manifestFd.close();
  }
  const manifestRole = await fileRole(manifestPath, INDEX);
  requireThat(manifestRole.sha256 === sha(manifest), 'INDEX_BYTES');
  const expected = new Map([...before, [INDEX, manifestRole]]);
  const archivePath = path.join(root, 'Yalken-app-readback.tar.gz');
  const archived = await open(archivePath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const fresh = await archived.stat({ bigint: true });
    requireThat(fresh.isFile() && fresh.uid === uid && fresh.dev === holder.dev && fresh.nlink === 1n &&
      (fresh.mode & 0o777n) === 0o600n && fresh.size === 0n, 'ARCHIVE_HOLDER');
    const digest = createHash('sha256');
    const bounded = boundedStream(LIMIT.compressed, 'ARCHIVE_COMPRESSED_LIMIT', digest);
    const drain = pipeline(bounded, createWriteStream(null, { fd: archived.fd, autoClose: false, start: 0 }),
      { signal: deadlineSignal(deadline) });
    try {
      await Promise.all([drain, archiveCommand(['--format', 'pax', ...TAR_OPTIONS, '-czf', '-',
        '-C', path.dirname(app), APP, '-C', manifestDir, INDEX], null, bounded, deadline)]);
    } catch (error) {
      bounded.destroy();
      await Promise.allSettled([drain]);
      throw error;
    }
    await archived.sync();
    const bound = await archived.stat({ bigint: true });
    const archiveSha256 = digest.digest('hex');
    const size = Number(bound.size);
    requireThat(bound.ino === fresh.ino && bound.dev === fresh.dev && bound.nlink === 1n &&
      size > 0 && size <= LIMIT.compressed && identity(bound) === identity(await lstat(archivePath, { bigint: true })), 'ARCHIVE_DRIFT');
    const raw = await verifyArchive(archived, size, archiveSha256, expected, deadline);
    if (checkCases) await checkCases(archived, size, archiveSha256, expected);
    requireThat(identity(bound) === identity(await archived.stat({ bigint: true })) &&
      identity(bound) === identity(await lstat(archivePath, { bigint: true })) &&
      identity(restoreRole) === identity(await apfs(restored, uid)) && !(await readdir(restored)).length,
    'RESTORE_DRIFT');
    await assertClosed(app);
    await archiveCommand([...TAR_OPTIONS, '--no-same-owner', '--keep-old-files', '-xzpf', '-', '-C', restored],
      createReadStream(null, { fd: archived.fd, autoClose: false, start: 0, end: size - 1 }), null, deadline);
    requireThat((await readdir(restored)).sort().join('\0') === [INDEX, APP].sort().join('\0'), 'READBACK_ROLE_COUNT');
    const physical = await inventory(path.join(restored, APP), APP, uid, deadline);
    const restoredManifestPath = path.join(restored, INDEX);
    requireThat(manifest.equals(await readFile(restoredManifestPath, LIMIT.metadata, 'READBACK_INDEX_BYTES')), 'READBACK_INDEX_BYTES');
    physical.set(INDEX, await fileRole(restoredManifestPath, INDEX));
    const nativeChanges = compareInventories(expected, physical);
    requireThat(identity(bound) === identity(await archived.stat({ bigint: true })) &&
      identity(bound) === identity(await lstat(archivePath, { bigint: true })), 'ARCHIVE_DRIFT');
    compareInventories(before, await inventory(app, APP, uid, deadline), true);
    await assertClosed(app);
    // Only digests and bounded counts leave the private runner roles.
    return { ...raw, archiveBytes: size, archiveSha256, manifestSha256: manifestRole.sha256, nativeChanges, ...composition };
  } finally {
    await archived.close();
  }
}

async function git(cwd, args, limit) {
  return command(COMMAND.git, ['--no-optional-locks', '-C', cwd, ...args], 'GIT_BINDING', limit);
}

async function bindCiCommit(root, commit, event, e) {
  const oid = /^[a-f0-9]{40}$/;
  requireThat(oid.test(commit), 'CI_CHECKOUT');
  const checkout = (await git(root, ['rev-parse', '--verify', 'HEAD'])).toString().trim();
  requireThat(checkout === commit, 'CI_CHECKOUT');

  // A shallow boundary suppresses traversal parents, but not the commit object's parent headers.
  const raw = await git(root, ['--no-replace-objects', 'cat-file', 'commit', checkout]);
  const digest = createHash('sha1').update('commit ' + raw.length + '\0').update(raw).digest('hex');
  const boundary = raw.indexOf('\n\n');
  requireThat(digest === checkout && boundary > 0 && boundary <= 65_536, 'CI_COMMIT_HEADER');
  const lines = raw.subarray(0, boundary).toString('latin1').split('\n');
  const treeLine = lines[0];
  const tree = treeLine.slice(5);
  requireThat(treeLine.startsWith('tree ') && oid.test(tree) &&
    !lines.some(line => /[\r\0]/.test(line)), 'CI_COMMIT_HEADER');
  const parentList = [];
  let at = 1;
  while (lines[at]?.startsWith('parent ')) {
    const parent = lines[at++].slice(7);
    requireThat(oid.test(parent) && !parentList.includes(parent), 'CI_COMMIT_HEADER');
    parentList.push(parent);
  }
  requireThat(!lines.slice(at).some(line => /^(tree|parent)(?:[ \t]|$)/.test(line)) &&
    (await git(root, ['rev-parse', '--verify', 'HEAD^{tree}'])).toString().trim() === tree, 'CI_COMMIT_HEADER');

  if (e.GITHUB_EVENT_NAME === 'push') {
    requireThat(e.GITHUB_REF === 'refs/heads/main' && e.GITHUB_REF_PROTECTED === 'true' &&
      event.ref === e.GITHUB_REF && event.after === commit && event.before === parentList[0] &&
      oid.test(event.before) && event.forced === false, 'CI_PUSH');
  } else {
    const pr = event.pull_request;
    requireThat(e.GITHUB_EVENT_NAME === 'pull_request' && ['opened', 'synchronize', 'reopened'].includes(event.action) &&
      Number.isSafeInteger(event.number) && event.number > 0 && e.GITHUB_REF === 'refs/pull/' + event.number + '/merge' &&
      pr?.base?.ref === 'main' && pr.base.repo?.id === event.repository.id && pr.head?.repo?.id === event.repository.id &&
      pr.head.repo.full_name === event.repository.full_name && parentList.length === 2 &&
      parentList[0] === pr.base.sha && parentList[1] === pr.head.sha, 'CI_PULL_REQUEST');
  }
  return tree;
}

async function readCiAdmission() {
  const e = process.env;
  const root = e.GITHUB_WORKSPACE;
  const runnerTemp = e.RUNNER_TEMP;
  const toolCache = e.RUNNER_TOOL_CACHE;
  const commit = e.GITHUB_SHA;
  requireThat(process.platform === 'darwin' && process.arch === 'arm64' && process.version === 'v22.12.0' &&
    process.getuid() === process.geteuid() && process.getuid() !== 0 &&
    e.GITHUB_ACTIONS === 'true' && e.GITHUB_REPOSITORY === 'KirPonomarev/yalken' &&
    /^[1-9][0-9]{0,18}$/.test(e.GITHUB_RUN_ID || '') && e.GITHUB_RUN_ATTEMPT === '1' &&
    /^[a-f0-9]{40}$/.test(commit || '') && root === process.cwd() &&
    path.isAbsolute(runnerTemp || '') && path.isAbsolute(toolCache || '') &&
    e.GITHUB_EVENT_PATH === path.join(runnerTemp, '_github_workflow', 'event.json'),
  'CI_ADMISSION');
  const expectedNode = path.join(toolCache, 'node', '22.12.0', 'arm64', 'bin', 'node');
  requireThat(await realpath(process.execPath) === expectedNode && await realpath(expectedNode) === expectedNode,
    'CI_NODE_IDENTITY');
  const uid = BigInt(process.getuid());
  await apfs(root, uid);
  await apfs(runnerTemp, uid);
  await physicalDirectory(path.dirname(e.GITHUB_EVENT_PATH), 'CI_EVENT');
  const s = await lstat(e.GITHUB_EVENT_PATH, { bigint: true });
  requireThat(s.isFile() && s.uid === uid && s.nlink === 1n, 'CI_EVENT');
  const event = parseJson(await readFile(e.GITHUB_EVENT_PATH, LIMIT.metadata, 'CI_EVENT'), 'CI_EVENT');
  requireThat(event.repository?.full_name === e.GITHUB_REPOSITORY && event.repository.private === false &&
    Number.isSafeInteger(event.repository.id) && event.repository.id > 0, 'CI_REPOSITORY');

  const tree = await bindCiCommit(root, commit, event, e);
  requireThat((await git(root, ['show', 'HEAD:.node-version'])).toString().trim() === '22.12.0', 'CI_CHECKOUT');
  const dirs = (await readdir(path.join(root, 'dist'))).filter(name => name.startsWith('mac'));
  const appRoles = [];
  for (const dir of dirs) {
    const candidate = path.join(root, 'dist', dir);
    await physicalDirectory(candidate, 'CI_APP_ROLE');
    if ((await readdir(candidate)).includes(APP)) appRoles.push(dir);
  }
  requireThat(appRoles.length === 1 && appRoles[0] === 'mac-arm64', 'CI_APP_ROLE');
  const app = path.join(root, 'dist', 'mac-arm64', APP);
  await apfs(app, uid);
  return { root, runnerTemp, app, binding: { commit, tree, architecture: 'arm64',
    run: e.GITHUB_RUN_ID, attempt: 1, event: e.GITHUB_EVENT_NAME } };
}

async function toolPins() {
  const entries = [process.execPath, ...Object.values(COMMAND)];
  const receipts = [];
  for (const name of entries) {
    const physical = await realpath(name);
    const handle = await open(physical, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const now = await handle.stat({ bigint: true });
      requireThat(now.isFile() && now.size <= 150_000_000n && (now.mode & 0o111n) !== 0n &&
        (now.mode & 0o022n) === 0n && (name === process.execPath || now.uid === 0n), 'TOOL_IDENTITY');
      const hash = sha(await readSized(handle, Number(now.size), 'TOOL_IDENTITY'));
      requireThat(identity(now) === identity(await handle.stat({ bigint: true })), 'TOOL_DRIFT');
      receipts.push([name, physical, identity(now), hash]);
    } finally {
      await handle.close();
    }
  }
  return receipts;
}

const LICENSE_FILES = new Map([
  ['LICENSE', 'Yalken-LICENSE.txt'], ['NOTICE', 'NOTICE.txt'], ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
]);
const ASAR = 'Contents/Resources/app.asar';
const UNPACKED = ASAR + '.unpacked';
const ABOUT = 'src/runtime-governance/docs/OPERATIONS/ABOUT_LICENSE_TEXT.md';
const STATIC_PATHS = new Set(['README.md', ...LICENSE_FILES.keys()]);
const GENERATED = new Set(['src/preload.bundle.cjs', 'src/renderer/editor.bundle.js']);
const NESTED_NOTICE = /^(licen[cs]e|copying|notice)([._-].+)?$/i;
const PACKAGE_METADATA = new Set([
  'devDependencies', 'scripts', 'directories', 'files', 'dist', 'build', 'config', 'keywords',
  'repository', 'bugs', 'homepage', 'contributors', 'maintainers', 'funding', 'engines',
  'eslintConfig', 'prettier', 'publishConfig', 'jest', 'ava', 'test', 'typedoc',
  '_id', '_integrity', '_resolved', '_from', '_where', '_requested', '_shasum', '_spec', 'readme', 'readmeFilename',
]);

function jsonEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
}

function stockSourceRead(root) {
  const identities = new Map();
  async function file(role, max = null) {
    logicalPath(role, 'COMPOSITION_PATH');
    const filename = path.join(root, role);
    requireThat(await realpath(path.dirname(filename)) === path.dirname(filename), 'COMPOSITION_PATH');
    const s = await lstat(filename, { bigint: true });
    const id = identity(s);
    requireThat(s.isFile() && s.nlink === 1n && (!identities.has(filename) || identities.get(filename) === id), 'COMPOSITION_SOURCE');
    identities.set(filename, id);
    const value = max === null ? await fileDigest(filename, s, 'COMPOSITION_SOURCE') : await readFile(filename, max, 'COMPOSITION_SOURCE');
    requireThat(identity(await lstat(filename, { bigint: true })) === id, 'COMPOSITION_SOURCE_DRIFT');
    return value;
  }
  async function verify() {
    for (const [filename, expected] of identities) {
      requireThat(await realpath(path.dirname(filename)) === path.dirname(filename) &&
        identity(await lstat(filename, { bigint: true })) === expected, 'COMPOSITION_SOURCE_DRIFT');
    }
  }
  return { file, verify };
}

function rowFor(rows, role, kind) {
  const row = rows.get(APP + '/' + role);
  requireThat(row && row.kind === kind, 'COMPOSITION_REQUIRED_ROLE');
  return row;
}

async function plist(filename, role) {
  const code = 'COMPOSITION_PLIST';
  const failure = stage => plistFailure(role, stage);
  const data = await command(COMMAND.plutil, ['-convert', 'json', '-o', '-', filename], code, undefined, failure);
  return parseJson(data, code, failure);
}

async function requireArm64(file) {
  const { handle, seen, size } = await openFile(file, 'COMPOSITION_EXECUTABLE');
  try {
    const header = Buffer.alloc(32);
    requireThat(size >= 32 && (await handle.read(header, 0, header.length, 0)).bytesRead === header.length &&
      header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === 0x0100000c &&
      identity(await handle.stat({ bigint: true })) === identity(seen), 'COMPOSITION_EXECUTABLE');
  } finally {
    await handle.close();
  }
}

function fromSupplier(role) {
  const rename = role.match(/^Contents\/Frameworks\/(Yalken Helper(?: \([A-Za-z]+\))?)\.app(\/.*)?$/);
  if (rename) {
    const helper = rename[1];
    const stock = helper.replace('Yalken', 'Electron');
    let suffix = rename[2] || '';
    if (suffix === '/Contents/MacOS/' + helper) suffix = '/Contents/MacOS/' + stock;
    return 'Contents/Frameworks/' + stock + '.app' + suffix;
  }
  return role === 'Contents/MacOS/Yalken' ? 'Contents/MacOS/Electron' : role;
}

function packageResource(role) {
  return role === ASAR || role === UNPACKED || role.startsWith(UNPACKED + '/') ||
    role === 'Contents/Resources/icon.icns' || role === 'Contents/Resources/LICENSES.chromium.html' ||
    role === 'Contents/Resources/licenses' ||
    [...LICENSE_FILES.values()].some(name => role === 'Contents/Resources/licenses/' + name) ||
    role === 'Contents/Resources/yalken-native' || role === 'Contents/Resources/yalken-native/project-archive-fs';
}

async function outerComposition(app, root, source, appRows, project, lock, deadline, verifiedUnpackedProducer) {
  const supplierPath = 'node_modules/electron/dist/Electron.app';
  const supplier = path.join(root, supplierPath);
  const stock = await inventory(supplier, APP, BigInt(process.getuid()), deadline);
  const rootPlist = 'Contents/Info.plist';
  const baseId = project.build?.appId;
  const electronLock = lock.packages?.['node_modules/electron'];
  const electronManifest = parseJson(await source.file('node_modules/electron/package.json', LIMIT.metadata), 'COMPOSITION_PRODUCER');
  const electronVersion = decode(await source.file('node_modules/electron/dist/version', 256), 'COMPOSITION_PRODUCER').trim().replace(/^v/, '');
  requireThat(baseId === 'com.kirpon.writereditor' && project.build?.productName === 'Yalken' &&
    electronManifest.name === 'electron' && electronManifest.version === electronVersion &&
    electronLock?.version === electronVersion && /^sha512-[A-Za-z0-9+/=]+$/.test(electronLock?.integrity || '') &&
    project.devDependencies?.electron === electronVersion, 'COMPOSITION_PRODUCER');

  for (const role of ['Contents', 'Contents/Frameworks', 'Contents/Resources', 'Contents/Resources/licenses',
    'Contents/Resources/yalken-native']) rowFor(appRows, role, 'directory');
  rowFor(appRows, ASAR, 'file');
  rowFor(appRows, rootPlist, 'file');
  requireThat(rowFor(appRows, 'Contents/Resources/icon.icns', 'file').sha256 === await source.file('build/icon.icns'), 'COMPOSITION_ICON');
  const native = 'Contents/Resources/yalken-native/project-archive-fs';
  const mainExecutable = 'Contents/MacOS/Yalken';
  for (const role of [native, mainExecutable]) {
    requireThat(rowFor(appRows, role, 'file').mode & 0o111, 'COMPOSITION_EXECUTABLE');
    await requireArm64(path.join(app, role));
  }

  const matched = new Set([APP]);
  for (const [name, row] of appRows) {
    if (name === APP) continue;
    const role = name.slice(APP.length + 1);
    if (packageResource(role)) continue;
    const originalRole = fromSupplier(role);
    const prior = stock.get(APP + '/' + originalRole);
    requireThat(prior && prior.kind === row.kind, 'COMPOSITION_OUTER_ROLE');
    matched.add(APP + '/' + originalRole);
    if (row.kind === 'symlink') {
      requireThat(prior.target === row.target, 'COMPOSITION_OUTER_LINK');
    } else if (row.kind === 'file') {
      const expected = await source.file(supplierPath + '/' + originalRole);
      requireThat(expected === prior.sha256, 'COMPOSITION_SOURCE_DRIFT');
      const helperPlist = /^Contents\/Frameworks\/Yalken Helper(?: \([A-Za-z]+\))?\.app\/Contents\/Info\.plist$/.test(role);
      if (role === rootPlist || helperPlist) {
        const [appPlistRole, supplierPlistRole] = PLIST_OUTER_ROLES.get(role) ?? [];
        const info = await plist(path.join(app, role), appPlistRole);
        const old = await plist(path.join(supplier, originalRole), supplierPlistRole);
        const helperName = path.basename(path.dirname(path.dirname(role)), '.app');
        const exe = helperPlist ? helperName : 'Yalken';
        checkPlist(info.CFBundleExecutable === exe, appPlistRole, 'APP_EXECUTABLE');
        if (helperPlist) {
          checkPlist(info.CFBundleIdentifier?.startsWith(baseId + '.'), appPlistRole, 'APP_HELPER_IDENTITY_PREFIX');
        } else {
          checkPlist(info.CFBundleIdentifier === baseId, appPlistRole, 'APP_ROOT_IDENTITY');
        }
        // Builder writes the executable key in the packaged copy of these stock helper plists.
        const omission = SUPPLIER_HELPER_OMISSIONS.get(supplierPlistRole);
        const verifiedOmission = omission?.path === originalRole && omission.sha256 === expected &&
          electronVersion === '43.8.4' &&
          lock.packages?.['node_modules/app-builder-lib']?.version === '26.15.7' &&
          lock.packages?.['node_modules/electron-builder']?.version === '26.15.7' &&
          old !== null && typeof old === 'object' && !Array.isArray(old) && !Object.hasOwn(old, 'CFBundleExecutable');
        if (!verifiedOmission) {
          checkPlist(typeof old.CFBundleExecutable === 'string', supplierPlistRole, 'SUPPLIER_EXECUTABLE_TYPE');
          checkPlist(old.CFBundleExecutable.startsWith('Electron'), supplierPlistRole, 'SUPPLIER_EXECUTABLE_PREFIX');
        }
        if (role === rootPlist) {
          checkPlist(info.CFBundleShortVersionString === project.version, appPlistRole, 'APP_SHORT_VERSION');
          checkPlist(info.NSAppTransportSecurity?.NSAllowsArbitraryLoads === false, appPlistRole, 'APP_ATS_ARBITRARY_LOADS');
          checkPlist(info.NSAppTransportSecurity?.NSAllowsLocalNetworking === false, appPlistRole, 'APP_ATS_LOCAL_NETWORKING');
        }
        // The builder may rewrite product identity, document declarations and generated integrity metadata.
        const generated = /^(CFBundle(?:DisplayName|Name|Executable|Identifier|ShortVersionString|Version|IconFile|IconName|DocumentTypes|URLTypes)|NS(?:HumanReadableCopyright|AppTransportSecurity|RequiresAquaSystemAppearance|HighResolutionCapable|LocalNetworkUsageDescription)|LS(?:ApplicationCategoryType|MinimumSystemVersion)|ElectronAsarIntegrity|UTExportedTypeDeclarations|UTImportedTypeDeclarations)$/;
        for (const key of new Set([...Object.keys(info), ...Object.keys(old)])) {
          requireThat(key.match(generated) || jsonEqual(info[key], old[key]), 'COMPOSITION_PLIST_FIELD');
        }
      } else {
        requireThat(row.sha256 === prior.sha256, 'COMPOSITION_OUTER_BYTES');
      }
    }
  }
  const allowStockEmptyLocales = verifiedUnpackedProducer === true && electronVersion === '43.8.4' &&
    lock.packages?.['node_modules/app-builder-lib']?.version === '26.15.7' &&
    lock.packages?.['node_modules/electron-builder']?.version === '26.15.7' &&
    lock.packages?.['node_modules/builder-util']?.version === '26.15.3';
  // The held inventory includes every parent, so an absent child proves this directory is a leaf.
  const supplierParents = allowStockEmptyLocales ? new Set(Array.from(stock.keys(), role => path.posix.dirname(role))) : null;
  for (const [role, row] of stock) {
    requireThat(matched.has(role) || role === APP + '/Contents/Resources/electron.icns' ||
      role === APP + '/Contents/Resources/icon.icns' ||
      (supplierParents && STOCK_EMPTY_LOCALE_ROLES.has(role) && row.kind === 'directory' && !supplierParents.has(role)),
    'COMPOSITION_SUPPLIER_MEMBER');
  }
  return stock.size;
}

function asarEntries(header) {
  const entries = new Map();
  function visit(nodes, parent = '') {
    requireThat(nodes && typeof nodes === 'object' && !Array.isArray(nodes), 'COMPOSITION_ASAR_HEADER');
    for (const [name, item] of Object.entries(nodes)) {
      requireThat(name && !name.includes('/') && item && typeof item === 'object', 'COMPOSITION_ASAR_PATH');
      const role = logicalPath(parent + name, 'COMPOSITION_ASAR_PATH');
      requireThat(!entries.has(role) && entries.size < LIMIT.roles && !Object.hasOwn(item, 'link'), 'COMPOSITION_ASAR_PATH');
      entries.set(role, item);
      if (Object.hasOwn(item, 'files')) visit(item.files, role + '/');
    }
  }
  visit(header.files);
  return entries;
}

function dependencyRoot(role) {
  const bits = role.split('/');
  const i = bits.lastIndexOf('node_modules');
  if (i === -1) return null;
  const first = bits[i + 1];
  if (!first) return null;
  const end = i + (first.startsWith('@') ? 3 : 2);
  return end < bits.length ? bits.slice(0, end).join('/') : null;
}

function comparePackageManifest(actual, expected) {
  requireThat(actual && expected && actual.name === expected.name && actual.version === expected.version &&
    typeof actual.name === 'string' && typeof actual.version === 'string', 'COMPOSITION_PACKAGE_MANIFEST');
  for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
    if (jsonEqual(actual[key], expected[key])) continue;
    requireThat(!Object.hasOwn(actual, key) && PACKAGE_METADATA.has(key), 'COMPOSITION_PACKAGE_MANIFEST');
  }
}

async function packedComposition(app, root, source, rows, project, lock) {
  const archive = path.join(app, ASAR);
  const ledger = lock.packages?.['node_modules/@electron/asar'];
  const readerPackage = parseJson(await source.file('node_modules/@electron/asar/package.json', LIMIT.metadata), 'COMPOSITION_ASAR_READER');
  requireThat(ledger?.version === '3.4.1' && readerPackage.version === ledger.version &&
    typeof ledger.integrity === 'string' && /^sha512-/.test(ledger.integrity), 'COMPOSITION_ASAR_READER');
  const require = createRequire(path.join(root, 'package.json'));
  const apiPath = require.resolve('@electron/asar');
  requireThat(apiPath.startsWith(path.join(root, 'node_modules/@electron/asar') + path.sep) &&
    await realpath(apiPath) === apiPath, 'COMPOSITION_ASAR_READER');
  const { getRawHeader } = require(apiPath);
  const bound = await openFile(archive, 'COMPOSITION_ASAR');
  try {
    const prefix = await readSized(bound.handle, 8, 'COMPOSITION_ASAR_HEADER');
    const extent = prefix.readUInt32LE(4);
    requireThat(prefix.readUInt32LE(0) === 4 && extent > 0 && extent <= LIMIT.metadata &&
      8 + extent < bound.size, 'COMPOSITION_ASAR_HEADER');
    const raw = getRawHeader(archive);
    requireThat(raw.headerSize === extent && typeof raw.headerString === 'string', 'COMPOSITION_ASAR_HEADER');
    const info = await plist(path.join(app, 'Contents/Info.plist'), 'PACKED_ASAR_APP_ROOT');
    requireThat(info.ElectronAsarIntegrity?.['Resources/app.asar']?.algorithm === 'SHA256' &&
      info.ElectronAsarIntegrity['Resources/app.asar'].hash === sha(Buffer.from(raw.headerString)), 'COMPOSITION_ASAR_INTEGRITY');

    const entries = asarEntries(raw.header);
    const packed = new Map(), chunks = [], unpacked = new Set();
    const locks = new Set(), packages = new Map();
    const gitPaths = new Set((await git(root, ['ls-files', '-z'])).toString().split('\0'));
    for (const [role, item] of entries) {
      if (Object.hasOwn(item, 'files')) {
        requireThat(role === 'src' || role.startsWith('src/') || role === 'node_modules' || role.startsWith('node_modules/'),
          'COMPOSITION_ASAR_PATH');
        continue;
      }
      requireThat(Number.isSafeInteger(item.size) && item.size >= 0 && item.size <= LIMIT.file &&
        (!Object.hasOwn(item, 'unpacked') || item.unpacked === true), 'COMPOSITION_ASAR_FILE');
      const isUnpacked = item.unpacked === true;
      const start = isUnpacked ? 0 : 8 + raw.headerSize + Number(item.offset);
      requireThat(isUnpacked || (typeof item.offset === 'string' && /^(0|[1-9][0-9]*)$/.test(item.offset) &&
        Number.isSafeInteger(start) && start >= 8 + raw.headerSize && start + item.size <= bound.size), 'COMPOSITION_ASAR_OFFSET');
      if (!isUnpacked && item.size > 0) chunks.push([start, start + item.size]);
      const digest = createHash('sha256');
      let literal = null;
      const manifest = role === 'package.json' || (dependencyRoot(role) && path.posix.basename(role) === 'package.json');
      if (isUnpacked) {
        const asset = rowFor(rows, UNPACKED + '/' + role, 'file');
        requireThat(asset.bytes === item.size, 'COMPOSITION_UNPACKED');
        unpacked.add(APP + '/' + UNPACKED + '/' + role);
        if (manifest) literal = await readFile(path.join(app, UNPACKED, role), LIMIT.metadata, 'COMPOSITION_PACKAGE_MANIFEST');
        packed.set(role, asset.sha256);
      } else {
        if (manifest) {
          requireThat(item.size <= LIMIT.metadata, 'COMPOSITION_PACKAGE_MANIFEST');
          literal = Buffer.alloc(item.size);
        }
        const buffer = Buffer.alloc(Math.min(65_536, item.size));
        for (let cursor = 0; cursor < item.size;) {
          const want = Math.min(buffer.length, item.size - cursor);
          const { bytesRead } = await bound.handle.read(buffer, 0, want, start + cursor);
          requireThat(bytesRead === want, 'COMPOSITION_ASAR_FILE');
          digest.update(buffer.subarray(0, want));
          if (literal) buffer.copy(literal, cursor, 0, want);
          cursor += want;
        }
        packed.set(role, digest.digest('hex'));
      }
      if (item.integrity) {
        requireThat(item.integrity.algorithm === 'SHA256' && item.integrity.hash === packed.get(role), 'COMPOSITION_ASAR_FILE_INTEGRITY');
      }

      if (role === 'package.json') {
        const actual = parseJson(literal, 'COMPOSITION_PACKAGE_MANIFEST');
        requireThat(actual.name === project.name && actual.main === project.main &&
          actual.version === project.version && actual.type === project.type &&
          jsonEqual(actual.dependencies, project.dependencies), 'COMPOSITION_PACKAGE_MANIFEST');
        for (const key of Object.keys(actual)) {
          requireThat(jsonEqual(actual[key], project[key]), 'COMPOSITION_PACKAGE_MANIFEST');
        }
      } else if (STATIC_PATHS.has(role) || (role.startsWith('src/') &&
        !role.startsWith('src/contracts/') && !role.endsWith('.ts'))) {
        requireThat(gitPaths.has(role) || GENERATED.has(role), 'COMPOSITION_PROJECT_ROLE');
        const expected = await source.file(role);
        requireThat(packed.get(role) === expected, 'COMPOSITION_PROJECT_BYTES');
        if (gitPaths.has(role)) requireThat(sha(await git(root, ['show', 'HEAD:' + role], LIMIT.file)) === expected, 'COMPOSITION_PROJECT_GIT');
      } else {
        const pkg = dependencyRoot(role);
        const installed = pkg && lock.packages?.[pkg];
        requireThat(installed && !installed.dev && typeof installed.version === 'string' &&
          typeof installed.integrity === 'string' && installed.integrity.startsWith('sha512-'), 'COMPOSITION_DEPENDENCY_LOCK');
        locks.add(pkg);
        if (role === pkg + '/package.json') {
          const physical = parseJson(await source.file(role, LIMIT.metadata), 'COMPOSITION_PACKAGE_MANIFEST');
          requireThat(physical.version === installed.version, 'COMPOSITION_DEPENDENCY_LOCK');
          comparePackageManifest(parseJson(literal, 'COMPOSITION_PACKAGE_MANIFEST'), physical);
          packages.set(pkg, physical);
        } else {
          requireThat(packed.get(role) === await source.file(role), 'COMPOSITION_DEPENDENCY_BYTES');
        }
      }
    }
    let next = 8 + raw.headerSize;
    for (const [start, end] of chunks.sort((a, b) => a[0] - b[0])) {
      requireThat(start === next, 'COMPOSITION_ASAR_OFFSET');
      next = end;
    }
    requireThat(next === bound.size &&
      identity(await bound.handle.stat({ bigint: true })) === identity(bound.seen) &&
      identity(await lstat(archive, { bigint: true })) === identity(bound.seen), 'COMPOSITION_ASAR_DRIFT');
    const diskFiles = [...rows.values()].filter(row => row.path.startsWith(APP + '/' + UNPACKED + '/') && row.kind !== 'directory');
    requireThat(diskFiles.length === unpacked.size && diskFiles.every(row => unpacked.has(row.path)), 'COMPOSITION_UNPACKED_ROLE');
    for (const row of rows.values()) {
      if (row.path === APP + '/' + UNPACKED || row.path.startsWith(APP + '/' + UNPACKED + '/')) {
        requireThat(row.kind !== 'directory' || diskFiles.some(file => file.path.startsWith(row.path + '/')), 'COMPOSITION_UNPACKED_ROLE');
      }
    }
    requireThat(locks.size === packages.size && [...locks].every(pkg => packages.has(pkg)), 'COMPOSITION_DEPENDENCY_MANIFEST');
    let nestedNoticeCount = 0;
    for (const pkg of packages.keys()) {
      const folder = path.join(root, pkg);
      await physicalDirectory(folder, 'COMPOSITION_DEPENDENCY_PATH');
      const notices = (await readdir(folder)).filter(name => NESTED_NOTICE.test(name));
      requireThat(notices.length > 0 && notices.every(name => packed.has(pkg + '/' + name)), 'COMPOSITION_DEPENDENCY_NOTICE');
      nestedNoticeCount += notices.length;
    }
    for (const [role, loose] of LICENSE_FILES) {
      const fromGit = await source.file(role);
      requireThat(packed.get(role) === fromGit &&
        rowFor(rows, 'Contents/Resources/licenses/' + loose, 'file').sha256 === fromGit, 'COMPOSITION_NOTICE');
    }
    const main = 'src/main.js';
    const mainBytes = await source.file(main, 4 * 1024 ** 2);
    const aboutBytes = await source.file(ABOUT, LIMIT.metadata);
    requireThat(packed.get(main) === sha(mainBytes) && packed.get(ABOUT) === sha(aboutBytes) &&
      decode(aboutBytes, 'COMPOSITION_ABOUT').match(/"[^"]+"/) &&
      ["id: 'help-about-licenses'", 'showAboutLicensesDialog()', 'Показать файлы лицензий',
        "'licenses', 'Yalken-LICENSE.txt'", 'shell.showItemInFolder(licenseFile)',
        'ensureAboutLicensesMenuEntry(customizedTemplate)'].every(text => mainBytes.includes(text)),
    'COMPOSITION_ABOUT');
    for (const role of [...GENERATED, 'src/renderer/index.html', 'src/renderer/assets/fonts/RobotoMono-OFL.txt']) {
      requireThat(packed.has(role), 'COMPOSITION_REQUIRED_PACKED_ROLE');
    }
    return { packedMembers: packed.size, lockedRuntimePackages: locks.size, nestedNoticeCount,
      asarSha256: rowFor(rows, ASAR, 'file').sha256, mainSha256: packed.get(main) };
  } finally {
    await bound.handle.close();
  }
}

async function ciComposition(app, root, source, rows, deadline) {
  const pkg = parseJson(await source.file('package.json', LIMIT.metadata), 'COMPOSITION_PROJECT');
  const lock = parseJson(await source.file('package-lock.json', LIMIT.metadata), 'COMPOSITION_LOCK');
  const verifiedUnpackedInputs = new Set();
  for (const role of ['package.json', 'package-lock.json', 'scripts/after-pack.cjs',
    'scripts/electron-download-config.cjs', 'scripts/build-project-archive-native.cjs',
    'scripts/build-renderer.mjs', '.github/workflows/product.yml']) {
    const sourceSha = await source.file(role);
    requireThat(sourceSha === sha(await git(root, ['show', 'HEAD:' + role])), 'COMPOSITION_PRODUCER_GIT');
    if (sourceSha === STOCK_UNPACKED_PRODUCER.get(role)) verifiedUnpackedInputs.add(role);
  }
  const afterPack = await source.file('scripts/after-pack.cjs', LIMIT.metadata);
  requireThat(['buildProjectArchiveNative({ arch, outputPath:', 'project-archive-fs',
    'THIRD_PARTY_NOTICES.txt', 'Yalken-LICENSE.txt'].every(text => afterPack.includes(text)),
  'COMPOSITION_NATIVE_PRODUCER');
  requireThat(typeof pkg.version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(pkg.version), 'COMPOSITION_VERSION');
  const verifiedUnpackedProducer = verifiedUnpackedInputs.size === STOCK_UNPACKED_PRODUCER.size;
  const supplierMembers = await outerComposition(app, root, source, rows, pkg, lock, deadline, verifiedUnpackedProducer);
  const packed = await packedComposition(app, root, source, rows, pkg, lock);
  // This is a package observation. A supplier copy and a matching Electron resource are not distribution authority.
  const supplierCreditsSha256 = await source.file('node_modules/electron/dist/LICENSES.chromium.html');
  const distributorCopy = rows.get(APP + '/Contents/Resources/LICENSES.chromium.html');
  requireThat(!distributorCopy || distributorCopy.sha256 === supplierCreditsSha256, 'COMPOSITION_SUPPLIER_CREDITS');
  return { supplierMembers, ...packed, supplierCreditsSha256, looseSupplierCredits: Boolean(distributorCopy) };
}

async function makeSyntheticFixture(root) {
  const app = path.join(root, APP);
  const contents = path.join(app, 'Contents');
  const resources = path.join(contents, 'Resources');
  const versions = path.join(contents, 'Versions');
  await mkdir(resources, { recursive: true, mode: 0o700 });
  await mkdir(path.join(resources, 'Empty'), { mode: 0o711 });
  await mkdir(path.join(versions, 'A'), { recursive: true, mode: 0o700 });
  const scene = path.join(resources, 'sample.txt');
  const handle = await open(scene, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o640);
  try {
    await handle.writeFile('Synthetic carrier bytes\n');
  } finally {
    await handle.close();
  }
  const { symlink } = await import('node:fs/promises');
  await symlink('A', path.join(versions, 'Current'));
  await symlink('../Versions/Current', path.join(resources, 'Pointer'));
  await command(COMMAND.xattr, ['-wx', 'com.apple.TextEncoding', '5554462D383B313334323137393834', scene], 'FIXTURE_METADATA');
  return app;
}

function mutateHeader(tar, selected, field, value) {
  const modified = Buffer.from(tar);
  for (let at = 0; at + 512 <= modified.length;) {
    const header = modified.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) break;
    const row = tarHeader(header);
    if (row.name === selected && row.type !== 'x') {
      const fieldAt = field === 'target' ? 157 : 0;
      header.fill(0, fieldAt, fieldAt + 100);
      header.write(value, fieldAt, 'ascii');
      header.fill(32, 148, 156);
      const sum = header.reduce((n, octet) => n + octet, 0);
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
      return modified;
    }
    at += 512 + Math.ceil(row.size / 512) * 512;
  }
  throw new TransferError('FIXTURE_HEADER');
}

async function fixtureControls(root, handle, size, digest, rows, deadline) {
  const file = APP + '/Contents/Resources/sample.txt';
  const link = APP + '/Contents/Versions/Current';
  const missing = new Map(rows);
  missing.delete(file);
  const extra = new Map([...rows, [file + '.extra', { ...rows.get(file), path: file + '.extra' }]]);
  const wrong = new Map(rows);
  wrong.set(file, { ...rows.get(file), sha256: '0'.repeat(64) });
  await assert.rejects(verifyArchive(handle, size, digest, missing, deadline),
    error => ['ARCHIVE_ROLE', 'ARCHIVE_COMPANION'].includes(error.code));
  await assert.rejects(verifyArchive(handle, size, digest, extra, deadline), { code: 'ARCHIVE_MISSING_ROLE' });
  await assert.rejects(verifyArchive(handle, size, digest, wrong, deadline), { code: 'ARCHIVE_FILE_BYTES' });

  requireThat(size < LIMIT.metadata, 'FIXTURE_ARCHIVE_SIZE');
  const data = Buffer.alloc(size);
  const { bytesRead } = await handle.read(data, 0, size, 0);
  requireThat(bytesRead === size, 'FIXTURE_ARCHIVE_SIZE');
  const { gunzipSync } = await import('node:zlib');
  const { Readable } = await import('node:stream');
  const tar = gunzipSync(data, { maxOutputLength: LIMIT.metadata });
  for (const [member, field, invalid, code] of [
    [file, 'name', '../outside', 'ARCHIVE_PATH'],
    [link, 'target', '../../../outside', 'ARCHIVE_ROLE'],
    [file, 'name', APP + '/Contents/Resources/._other', 'ARCHIVE_COMPANION'],
  ]) {
    const changed = mutateHeader(tar, member, field, invalid);
    await assert.rejects(inspectTar(Readable.from([changed]), rows), { code });
  }
  requireThat((await readdir(path.join(root, 'restored'))).length === 0, 'FIXTURE_PARTIAL_RESTORE');
}

async function shallowAdmissionControls(root) {
  const repo = path.join(root, 'shallow-git-fixture');
  await mkdir(repo, { mode: 0o700 });
  await git(repo, ['init', '--quiet', '--template=', '--initial-branch=fixture', '--object-format=sha1']);
  async function fixtureObject(name, content, type, retain) {
    const filename = path.join(repo, name);
    await writeFixtureFile(filename, content);
    const argv = ['hash-object', '-t', type, ...(retain ? ['-w'] : []), filename];
    return (await git(repo, argv)).toString().trim();
  }
  const tree = await fixtureObject('empty-tree', '', 'tree', true);
  function fixtureCommit(name, parents, retain) {
    const person = 'Carrier fixture <fixture@example.invalid> 1700000000 +0000';
    const lines = ['tree ' + tree, ...parents.map(parent => 'parent ' + parent),
      'author ' + person, 'committer ' + person, '', name, ''];
    return fixtureObject(name, lines.join('\n'), 'commit', retain);
  }
  const base = await fixtureCommit('base', [], false);
  const branch = await fixtureCommit('branch', [], false);
  const push = await fixtureCommit('push', [base], true);
  const merge = await fixtureCommit('merge', [base, branch], true);
  await writeFixtureFile(path.join(repo, '.git', 'shallow'), push + '\n' + merge + '\n');
  assert.equal((await git(repo, ['rev-parse', '--is-shallow-repository'])).toString().trim(), 'true');
  await assert.rejects(git(repo, ['cat-file', '-e', base]), { code: 'GIT_BINDING' });
  await assert.rejects(git(repo, ['cat-file', '-e', branch]), { code: 'GIT_BINDING' });

  const repository = { id: 1, full_name: 'fixture/repo' };
  const pushEnv = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true' };
  const pushEvent = { ref: 'refs/heads/main', before: base, after: push, forced: false };
  await git(repo, ['update-ref', 'HEAD', push]);
  assert.equal((await git(repo, ['show', '-s', '--format=%P', 'HEAD'])).toString().trim(), '');
  assert.equal(await bindCiCommit(repo, push, pushEvent, pushEnv), tree);
  await assert.rejects(bindCiCommit(repo, push, { ...pushEvent, before: branch }, pushEnv), { code: 'CI_PUSH' });

  const prEnv = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge' };
  const prior = { ref: 'main', repo: repository, sha: base };
  const incoming = { repo: repository, sha: branch };
  const prEvent = { action: 'opened', number: 1, repository, pull_request: { base: prior, head: incoming } };
  await git(repo, ['update-ref', 'HEAD', merge]);
  assert.equal((await git(repo, ['show', '-s', '--format=%P', 'HEAD'])).toString().trim(), '');
  assert.equal(await bindCiCommit(repo, merge, prEvent, prEnv), tree);
  assert.equal(await bindCiCommit(repo, merge, { ...pushEvent, after: merge }, pushEnv), tree);
  await assert.rejects(bindCiCommit(repo, merge, {
    ...prEvent, pull_request: { base: { ...prior, sha: branch }, head: { ...incoming, sha: base } },
  }, prEnv), { code: 'CI_PULL_REQUEST' });
  await assert.rejects(bindCiCommit(repo, push, pushEvent, pushEnv), { code: 'CI_CHECKOUT' });
  return { accepted: 3, refused: 3 };
}

async function writeFixtureFile(filename, data) {
  const handle = await open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

async function selfTest() {
  requireThat(process.platform === 'darwin' && process.arch === 'arm64' && process.version === 'v22.12.0', 'FIXTURE_RUNTIME');
  const root = await makeHolder('/private/tmp');
  const original = await physicalDirectory(root, 'HOLDER_PATH');
  const deadline = Date.now() + LIMIT.overallTime;
  try {
    const app = await makeSyntheticFixture(root);
    const result = await transfer(app, root, { fixture: true }, async () => ({ fixture: true }), deadline,
      (...args) => fixtureControls(root, ...args, deadline));
    requireThat(result.members === 10 && result.metadataCompanions > 0 && result.nativeChanges.inode === result.members,
      'FIXTURE_READBACK');
    const shallowAdmission = await shallowAdmissionControls(root);
    return { status: 'APP_TRANSFER_SELF_TEST_PASS', controls: 6, shallowAdmission, ...result };
  } finally {
    const end = await physicalDirectory(root, 'HOLDER_PATH');
    requireThat(end.dev === original.dev && end.ino === original.ino && end.uid === original.uid, 'HOLDER_DRIFT');
    await rm(root, { recursive: true });
  }
}

async function ci() {
  const deadline = Date.now() + LIMIT.overallTime;
  const { root, runnerTemp, app, binding } = await readCiAdmission();
  const tools = await toolPins();
  const source = stockSourceRead(root);
  const pkg = parseJson(await source.file('package.json', LIMIT.metadata), 'COMPOSITION_PROJECT');
  binding.version = pkg.version;
  const holder = await makeHolder(runnerTemp);
  const result = await transfer(app, holder, binding, rows => ciComposition(app, root, source, rows, deadline), deadline);
  await source.verify();
  const end = await readCiAdmission();
  const expected = { ...end.binding, version: pkg.version };
  requireThat(jsonEqual(expected, binding) && app === end.app && jsonEqual(tools, await toolPins()) &&
    Date.now() < deadline, 'CI_SOURCE_DRIFT');
  return { status: 'APP_TRANSFER_READBACK_PASS', ...result };
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    requireThat(args.length === 1 && (args[0] === '--ci' || args[0] === '--self-test'), 'ARGUMENT');
    const result = await (args[0] === '--ci' ? ci() : selfTest());
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const code = error instanceof TransferError ? error.code : 'INTERNAL_FAILURE';
    const receipt = { status: 'APP_TRANSFER_STOP', code };
    if (code === 'COMPOSITION_PLIST') {
      // Only closed enum values from the first observed plist failure enter the public log.
      const { role, stage, check } = error.plistWitness ?? {};
      receipt.role = PLIST_ROLES.has(role) ? role : 'UNKNOWN';
      receipt.stage = PLIST_STAGES.has(stage) ? stage : 'UNKNOWN';
      receipt.check = PLIST_CHECKS.has(check) ? check : 'UNKNOWN';
    }
    const archiveVerification = archiveVerificationReceipts.get(error);
    if (archiveVerification) receipt.archiveVerification = archiveVerification;
    process.stdout.write(JSON.stringify(receipt) + '\n');
    process.exitCode = 1;
  }
}
