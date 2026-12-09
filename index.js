/**
 * datachannel-file-transfer
 * Send files over a WebRTC RTCDataChannel, in both directions, with
 * chunking, backpressure, progress events and delivery confirmation.
 *
 * MIT License
 */

const DEFAULTS = {
  chunkSize: 64 * 1024,           // bytes per data-channel message
  readSize: 1024 * 1024,          // bytes read from disk at once
  bufferHigh: 8 * 1024 * 1024,    // pause sending above this many queued bytes
  bufferLow: 1024 * 1024,         // resume sending below this
  storage: 'memory',              // 'memory' | 'auto' (write big incoming files to disk)
  diskThreshold: 1024 * 1024      // with storage 'auto': files at least this big go to disk
};

/* ------------------------------------------------------------------------ *
 * Disk storage for incoming files (storage: 'auto')
 *
 * Incoming chunks are written into the Origin Private File System (OPFS)
 * while they arrive, so a 2 GB video never has to fit in memory. Safari only
 * allows fast synchronous file writes inside a worker, so the writing happens
 * in a small worker built from the source below (no extra file to host).
 * ------------------------------------------------------------------------ */

const DISK_FOLDER = 'datachannel-file-transfer';
const DISK_MAX_AGE = 24 * 60 * 60 * 1000;     // leftovers older than this are removed
const DISK_MARGIN = 50 * 1024 * 1024;         // keep this much storage quota free

const WORKER_SOURCE = `'use strict';
const FOLDER = ${JSON.stringify(DISK_FOLDER)};
const open = new Map();                       // key -> { access, at }
let chain = Promise.resolve();

async function sessionDir(dir, create) {
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle(FOLDER, { create: true });
  return base.getDirectoryHandle(dir, { create });
}

const ops = {
  async cleanup({ keep, maxAge }) {
    const root = await navigator.storage.getDirectory();
    const base = await root.getDirectoryHandle(FOLDER, { create: true });
    const names = [];
    for await (const name of base.keys()) names.push(name);
    for (const name of names) {
      const m = /^s-(\\d+)-/.exec(name);
      if (name === keep || (m && Date.now() - Number(m[1]) < maxAge)) continue;
      try { await base.removeEntry(name, { recursive: true }); } catch (e) { /* still in use */ }
    }
    return true;
  },
  async selftest({ dir }) {
    const folder = await sessionDir(dir, true);
    const fh = await folder.getFileHandle('selftest', { create: true });
    const access = await fh.createSyncAccessHandle();
    const data = new Uint8Array(4096);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    access.truncate(0);
    access.write(data.subarray(0, 1000), { at: 0 });
    access.write(data.subarray(1000), { at: 1000 });
    access.flush();
    const back = new Uint8Array(4096);
    access.read(back, { at: 0 });
    const size = access.getSize();
    access.close();
    await folder.removeEntry('selftest');
    if (size !== 4096 || !back.every((v, i) => v === data[i])) throw new Error('self-test failed');
    return true;
  },
  async open({ dir, key }) {
    const folder = await sessionDir(dir, true);
    const fh = await folder.getFileHandle(key, { create: true });
    const access = await fh.createSyncAccessHandle();
    access.truncate(0);
    open.set(key, { access, at: 0 });
    return null;
  },
  async write({ key, buf }) {
    const f = open.get(key);
    if (!f) throw new Error('file not open');
    const bytes = new Uint8Array(buf);
    let done = 0;
    while (done < bytes.length) {
      const n = f.access.write(bytes.subarray(done), { at: f.at + done });
      if (!n) throw new Error('disk full');
      done += n;
    }
    f.at += bytes.length;
    return null;
  },
  async close({ key }) {
    const f = open.get(key);
    if (!f) throw new Error('file not open');
    open.delete(key);
    f.access.flush();
    const size = f.access.getSize();
    f.access.close();
    return { size };
  },
  async discard({ dir, key }) {
    const f = open.get(key);
    if (f) { open.delete(key); try { f.access.close(); } catch (e) { /* ignore */ } }
    try { await (await sessionDir(dir, true)).removeEntry(key); } catch (e) { /* gone */ }
    return true;
  }
};

self.onmessage = (e) => {
  const msg = e.data || {};
  chain = chain.then(async () => {
    try {
      const result = await ops[msg.op](msg);
      if (msg.reply) self.postMessage({ reply: msg.reply, ok: true, result });
    } catch (err) {
      self.postMessage({ reply: msg.reply || 0, key: msg.key || null, ok: false, error: String((err && err.message) || err) });
    }
  });
};`;

let diskPromise = null;

/** One disk writer per page, shared by every transfer. Rejects if OPFS can't be used. */
function getDisk() {
  if (diskPromise) return diskPromise;
  diskPromise = (async () => {
    if (typeof Worker === 'undefined' || typeof navigator === 'undefined' ||
        !navigator.storage || !navigator.storage.getDirectory) {
      throw new Error('Disk storage is not supported in this browser');
    }
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
    const worker = new Worker(url);
    const dir = 's-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const waiting = new Map();
    const failed = new Set();
    let seq = 0;

    worker.onmessage = (e) => {
      const m = e.data || {};
      if (m.reply && waiting.has(m.reply)) {
        const p = waiting.get(m.reply);
        waiting.delete(m.reply);
        if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
      } else if (!m.ok && m.key) {
        failed.add(m.key);                    // a write failed, usually a full disk
      }
    };
    worker.onerror = () => {
      waiting.forEach((p) => p.reject(new Error('Disk writer stopped')));
      waiting.clear();
    };

    const call = (op, data) => new Promise((resolve, reject) => {
      const reply = ++seq;
      waiting.set(reply, { resolve, reject });
      worker.postMessage(Object.assign({ op, reply, dir }, data));
    });
    const post = (op, data, transfer) => worker.postMessage(Object.assign({ op, dir }, data), transfer || []);

    try {
      await call('cleanup', { keep: dir, maxAge: DISK_MAX_AGE });
      await call('selftest');
    } catch (err) {
      worker.terminate();
      throw err;
    }

    const disk = {
      free: null,
      refreshFree() {
        if (!navigator.storage.estimate) return Promise.resolve();
        return navigator.storage.estimate()
          .then((e) => { if (e && e.quota) disk.free = e.quota - (e.usage || 0); })
          .catch(() => {});
      },
      hasRoom(size) {
        return disk.free === null || disk.free > size + DISK_MARGIN;
      },
      open(key, size) {
        if (disk.free !== null) disk.free -= size;   // reserve until the next estimate
        post('open', { key });
      },
      write(key, buf) {
        post('write', { key, buf }, [buf]);          // the buffer moves to the worker
      },
      async finish(key, size) {
        const res = await call('close', { key });
        if (failed.has(key)) throw new Error('Not enough free space to save the file');
        if (!res || res.size !== size) throw new Error('File was not saved completely');
        const root = await navigator.storage.getDirectory();
        const folder = await (await root.getDirectoryHandle(DISK_FOLDER)).getDirectoryHandle(dir);
        const stored = await (await folder.getFileHandle(key)).getFile();
        if (stored.size !== size) throw new Error('File was not saved completely');
        disk.refreshFree();
        return stored;
      },
      discard(key) {
        failed.delete(key);
        call('discard', { key }).catch(() => {});
      },
      failed
    };
    await disk.refreshFree();
    return disk;
  })();
  return diskPromise;
}

/**
 * Delete every file this library has stored on disk (storage: 'auto').
 * Files you still hold as File objects can no longer be read afterwards.
 * @returns {Promise<void>}
 */
export async function clearStoredFiles() {
  if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(DISK_FOLDER, { recursive: true });
  } catch (e) {
    // nothing stored, or a file is still being written
  }
}

/**
 * Attach file transfer to an open (or opening) RTCDataChannel.
 *
 * @param {RTCDataChannel} channel
 * @param {object} [options]
 * @param {(info: {id:number, name:string, size:number, type:string}) => void} [options.onIncoming]
 *        A file has started arriving.
 * @param {(file: File|Blob, info: {id:number, name:string, size:number, type:string}) => void} [options.onFile]
 *        A file has fully arrived.
 * @param {(p: {id:number, name:string, direction:'send'|'receive', bytes:number, total:number}) => void} [options.onProgress]
 * @param {(err: Error, info?: {id:number, name:string, direction:'send'|'receive'}) => void} [options.onError]
 * @param {number} [options.chunkSize]
 * @param {number} [options.readSize]
 * @param {number} [options.bufferHigh]
 * @param {number} [options.bufferLow]
 * @param {'memory'|'auto'} [options.storage]
 *        'auto' writes incoming files of at least `diskThreshold` bytes to disk (OPFS)
 *        while they arrive, falling back to memory where that isn't possible.
 * @param {number} [options.diskThreshold]
 */
export function createFileTransfer(channel, options = {}) {
  const opt = Object.assign({}, DEFAULTS, options);
  const noop = () => {};
  const onIncoming = opt.onIncoming || noop;
  const onFile = opt.onFile || noop;
  const onProgress = opt.onProgress || noop;
  const onError = opt.onError || noop;

  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = opt.bufferLow;

  let nextId = 1;
  let incoming = null;              // file currently arriving
  const queue = [];                 // files waiting to be sent
  const waiting = new Map();        // id -> {resolve, reject} until the receiver confirms
  let sending = false;
  let closed = false;
  let finishing = 0;                // files being closed on disk
  let disk = null;                  // set once the disk writer is ready
  let diskSeq = 0;

  if (opt.storage === 'auto') {
    getDisk().then((d) => { disk = d; }, () => { disk = null; });
  }

  function discard(f) {
    if (f && f.key && disk) disk.discard(f.key);
  }

  function sendJSON(obj) {
    if (channel.readyState === 'open') channel.send(JSON.stringify(obj));
  }

  function waitForBuffer() {
    return new Promise((resolve, reject) => {
      const done = () => { clearInterval(timer); channel.removeEventListener('bufferedamountlow', check); };
      const check = () => {
        if (channel.readyState !== 'open') { done(); reject(new Error('Channel closed')); }
        else if (channel.bufferedAmount <= opt.bufferLow) { done(); resolve(); }
      };
      const timer = setInterval(check, 200);   // some browsers miss the event
      channel.addEventListener('bufferedamountlow', check);
    });
  }

  function waitForOpen() {
    if (channel.readyState === 'open') return Promise.resolve();
    return new Promise((resolve, reject) => {
      channel.addEventListener('open', () => resolve(), { once: true });
      channel.addEventListener('close', () => reject(new Error('Channel closed')), { once: true });
    });
  }

  async function pump() {
    if (sending) return;
    sending = true;
    try {
      await waitForOpen();
      while (queue.length) {
        const job = queue.shift();
        const { id, file } = job;
        const name = file.name || 'file';
        const total = file.size;
        try {
          channel.send(JSON.stringify({ t: 'meta', id, name, size: total, type: file.type || 'application/octet-stream' }));
          waiting.set(id, job);
          let offset = 0;
          while (offset < total) {
            const buf = await file.slice(offset, offset + opt.readSize).arrayBuffer();
            for (let i = 0; i < buf.byteLength; i += opt.chunkSize) {
              if (channel.readyState !== 'open') throw new Error('Channel closed');
              if (channel.bufferedAmount > opt.bufferHigh) await waitForBuffer();
              channel.send(buf.slice(i, i + opt.chunkSize));
            }
            offset += buf.byteLength;
            onProgress({ id, name, direction: 'send', bytes: Math.max(0, offset - channel.bufferedAmount), total });
          }
          channel.send(JSON.stringify({ t: 'end', id }));
          onProgress({ id, name, direction: 'send', bytes: total, total });
        } catch (err) {
          waiting.delete(id);
          job.reject(err);
          onError(err, { id, name, direction: 'send' });
          if (channel.readyState !== 'open') break;
          sendJSON({ t: 'abort', id });
        }
      }
    } catch (err) {
      // channel never opened
    } finally {
      sending = false;
      if (channel.readyState !== 'open') failAll(new Error('Channel closed'));
    }
  }

  function failAll(err) {
    queue.splice(0).forEach((job) => job.reject(err));
    waiting.forEach((job) => job.reject(err));
    waiting.clear();
    if (incoming) {
      onError(err, { id: incoming.id, name: incoming.name, direction: 'receive' });
      discard(incoming);
      incoming = null;
    }
  }

  function asFile(parts, name, type) {
    try { return new File(parts, name, { type }); }
    catch (e) { return new Blob(parts, { type }); }
  }

  function onMessage(ev) {
    const data = ev.data;
    if (typeof data !== 'string') {
      if (!incoming) return;
      incoming.bytes += data.byteLength;       // count before the buffer moves to the worker
      if (incoming.key) disk.write(incoming.key, data);
      else incoming.chunks.push(data);
      onProgress({ id: incoming.id, name: incoming.name, direction: 'receive', bytes: incoming.bytes, total: incoming.size });
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }

    if (msg.t === 'meta') {
      const info = {
        id: msg.id,
        name: String(msg.name || 'file').replace(/[\/\\]/g, '_').slice(0, 255),
        size: Number(msg.size) || 0,
        type: String(msg.type || 'application/octet-stream')
      };
      incoming = Object.assign({ chunks: [], bytes: 0, key: null }, info);
      if (disk && info.size >= opt.diskThreshold && disk.hasRoom(info.size)) {
        incoming.key = 'f' + (++diskSeq) + '-' + info.id;
        disk.open(incoming.key, info.size);
      }
      onIncoming(info);
    } else if (msg.t === 'end' && incoming && incoming.id === msg.id) {
      const f = incoming;
      incoming = null;
      const info = { id: f.id, name: f.name, size: f.size, type: f.type };
      if (f.bytes !== f.size) {
        onError(new Error('File arrived incomplete'), Object.assign({ direction: 'receive' }, info));
        discard(f);
        return;
      }
      if (f.key) {
        finishing++;
        disk.finish(f.key, f.size).then((stored) => {
          sendJSON({ t: 'got', id: f.id });
          onFile(asFile([stored], f.name, f.type), Object.assign({ stored: 'disk' }, info));
        }, (err) => {
          sendJSON({ t: 'fail', id: f.id });
          onError(err, Object.assign({ direction: 'receive' }, info));
          discard(f);
        }).finally(() => { finishing--; });
        return;
      }
      const file = asFile(f.chunks, f.name, f.type);
      f.chunks = null;
      sendJSON({ t: 'got', id: f.id });
      onFile(file, Object.assign({ stored: 'memory' }, info));
    } else if (msg.t === 'abort' && incoming && incoming.id === msg.id) {
      onError(new Error('Sender cancelled the file'), { id: incoming.id, name: incoming.name, direction: 'receive' });
      discard(incoming);
      incoming = null;
    } else if (msg.t === 'got') {
      const job = waiting.get(msg.id);
      if (job) { waiting.delete(msg.id); job.resolve(); }
    } else if (msg.t === 'fail') {
      // The receiver got every byte but could not save the file (for example a full disk).
      const job = waiting.get(msg.id);
      if (job) {
        waiting.delete(msg.id);
        const err = new Error('The other side could not save the file');
        job.reject(err);
        onError(err, { id: msg.id, name: job.file.name || 'file', direction: 'send' });
      }
    }
  }

  function onClose() {
    closed = true;
    failAll(new Error('Channel closed'));
  }

  channel.addEventListener('message', onMessage);
  channel.addEventListener('close', onClose);

  return {
    /**
     * Queue a File or Blob for sending. Resolves when the other side has
     * received the whole file, rejects if it could not be delivered.
     * @param {File|Blob} file
     * @returns {Promise<void>}
     */
    sendFile(file) {
      if (closed) return Promise.reject(new Error('Channel closed'));
      return new Promise((resolve, reject) => {
        queue.push({ id: nextId++, file, resolve, reject });
        pump();
      });
    },

    /** Send several files one after another. */
    sendFiles(files) {
      return Promise.all(Array.from(files, (f) => this.sendFile(f)));
    },

    /** True while files are being sent or received. */
    get busy() {
      return sending || queue.length > 0 || waiting.size > 0 || incoming !== null || finishing > 0;
    },

    /** Stop listening to the channel. Does not close the channel itself. */
    destroy() {
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
      closed = true;
      failAll(new Error('Transfer destroyed'));
    }
  };
}

export default createFileTransfer;
