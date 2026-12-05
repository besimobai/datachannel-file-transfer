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
  bufferLow: 1024 * 1024          // resume sending below this
};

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
      incoming = null;
    }
  }

  function onMessage(ev) {
    const data = ev.data;
    if (typeof data !== 'string') {
      if (!incoming) return;
      incoming.chunks.push(data);
      incoming.bytes += data.byteLength;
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
      incoming = Object.assign({ chunks: [], bytes: 0 }, info);
      onIncoming(info);
    } else if (msg.t === 'end' && incoming && incoming.id === msg.id) {
      const f = incoming;
      incoming = null;
      const info = { id: f.id, name: f.name, size: f.size, type: f.type };
      if (f.bytes !== f.size) {
        onError(new Error('File arrived incomplete'), Object.assign({ direction: 'receive' }, info));
        return;
      }
      let file;
      try { file = new File(f.chunks, f.name, { type: f.type }); }
      catch (e) { file = new Blob(f.chunks, { type: f.type }); }
      f.chunks = null;
      sendJSON({ t: 'got', id: f.id });
      onFile(file, info);
    } else if (msg.t === 'abort' && incoming && incoming.id === msg.id) {
      onError(new Error('Sender cancelled the file'), { id: incoming.id, name: incoming.name, direction: 'receive' });
      incoming = null;
    } else if (msg.t === 'got') {
      const job = waiting.get(msg.id);
      if (job) { waiting.delete(msg.id); job.resolve(); }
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
      return sending || queue.length > 0 || waiting.size > 0 || incoming !== null;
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
