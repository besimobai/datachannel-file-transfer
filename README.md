# datachannel-file-transfer

[![Tests](https://github.com/besimobai/datachannel-file-transfer/actions/workflows/test.yml/badge.svg)](https://github.com/besimobai/datachannel-file-transfer/actions/workflows/test.yml)

Send files between two browsers over a WebRTC `RTCDataChannel`.

- Works in both directions on the same channel
- Splits big files into chunks and reads them from disk a piece at a time
- Backpressure: waits when the channel's buffer is full, so large files don't crash the tab
- Progress events for sending and receiving
- `sendFile()` resolves only when the other side has the whole file
- Optional: writes big incoming files straight to disk while they arrive, so a
  2 GB video doesn't have to fit in a phone's memory
- Zero dependencies, one file, ES module with TypeScript types

It does **not** connect the two browsers for you. Use whatever you already use for that
(your own signaling, [PeerJS](https://peerjs.com), simple-peer, …) and hand the
resulting data channel to this library.

## Install

```bash
npm install datachannel-file-transfer
```

Or without a build step:

```html
<script type="module">
  import { createFileTransfer } from 'https://cdn.jsdelivr.net/npm/datachannel-file-transfer@0.3.0/index.js';
</script>
```

## Usage

```js
import { createFileTransfer } from 'datachannel-file-transfer';

// `channel` is an RTCDataChannel you already created (open or still opening)
const transfer = createFileTransfer(channel, {
  onIncoming(info) {
    console.log('receiving', info.name, info.size, 'bytes');
  },
  onProgress({ name, direction, bytes, total }) {
    console.log(direction, name, Math.round(bytes / total * 100) + '%');
  },
  onFile(file, info) {
    // file is a File: save it, show it, upload it…
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = info.name;
    a.textContent = 'Save ' + info.name;
    document.body.append(a);
  },
  onError(err, info) {
    console.warn('transfer failed', info && info.name, err.message);
  }
});

// Send files picked by the user
input.addEventListener('change', async () => {
  for (const file of input.files) {
    await transfer.sendFile(file);   // resolves once the other side has it
  }
});
```

### With PeerJS

```js
const peer = new Peer();
const conn = peer.connect(otherId, { reliable: true, serialization: 'raw' });
conn.on('open', () => {
  const transfer = createFileTransfer(conn.dataChannel, { onFile: save });
});
```

Use `serialization: 'raw'` so PeerJS doesn't re-encode the messages, and attach the
library on **both** sides.

### Saving big files to disk

By default a received file is collected in memory. With `storage: 'auto'`, files of at
least `diskThreshold` bytes (1 MiB by default) are written to the browser's
[Origin Private File System](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)
while they arrive, so memory use stays flat even for very large files:

```js
const transfer = createFileTransfer(channel, {
  storage: 'auto',
  onFile(file, info) {
    console.log(info.name, 'kept in', info.stored);   // 'disk' or 'memory'
    // `file` is a normal File: save, share or upload it as usual
  }
});
```

- Works in Chrome, Edge and Firefox, and in Safari on iOS and macOS 15.2+. The
  writing happens in a small worker the library creates itself, so there is no
  extra file to host.
- Before using disk it runs a quick self-test and checks the free storage quota.
  If anything is missing, it quietly uses memory instead.
- Stored files stay on disk so you can still save them later. Leftovers older than
  24 hours are deleted automatically, or call `clearStoredFiles()` yourself, for
  example when the user leaves:

```js
import { clearStoredFiles } from 'datachannel-file-transfer';
await clearStoredFiles();
```

If the receiver gets every byte but can't save the file (for example a full disk),
it tells the sender, and the sender's `sendFile()` promise rejects.

## API

### `createFileTransfer(channel, options?)`

| option | default | |
|---|---|---|
| `onIncoming(info)` | | a file started arriving: `{ id, name, size, type }` |
| `onFile(file, info)` | | a file fully arrived; `info.stored` is `'memory'` or `'disk'` |
| `onProgress(p)` | | `{ id, name, direction: 'send' \| 'receive', bytes, total }` |
| `onError(err, info?)` | | a send or receive failed |
| `chunkSize` | 64 KiB | bytes per channel message |
| `readSize` | 1 MiB | bytes read from disk at once |
| `bufferHigh` | 8 MiB | pause sending above this many queued bytes |
| `bufferLow` | 1 MiB | resume below this |
| `storage` | `'memory'` | `'auto'` writes big incoming files to disk (see above) |
| `diskThreshold` | 1 MiB | with `storage: 'auto'`, files at least this big go to disk |

Returns:

- `sendFile(file)` → `Promise<void>`: queues a `File` or `Blob`; files go one at a time in order
- `sendFiles(files)` → `Promise<void[]>`
- `busy`: `true` while anything is sending or arriving
- `destroy()`: stop listening (does not close the channel)

### `clearStoredFiles()`

Deletes every file stored on disk by `storage: 'auto'`. Returns a `Promise`.

## Connecting phones on different networks

This library only moves files over a data channel that is already open. Whether
that channel can open depends on your WebRTC setup:

- On the same Wi-Fi, or with friendly networks, the two browsers connect directly.
- On mobile data and many office or school networks a direct connection is blocked.
  Then you need a **TURN relay** in your `iceServers`. The relay only forwards the
  encrypted data and can't read the files.

Free and cheap options:

- [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/):
  1,000 GB a month free. It needs short-lived credentials, which you can hand out
  from a tiny Cloudflare Worker:

  ```js
  // Worker: returns { iceServers: [...] } with credentials valid for 24 h
  export default {
    async fetch(request, env) {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: 86400 })
        }
      );
      return new Response(await res.text(), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': 'https://your-site.example' }
      });
    }
  };
  ```

  ```js
  // Browser
  const { iceServers } = await (await fetch('https://your-worker.workers.dev/')).json();
  const pc = new RTCPeerConnection({ iceServers });
  // With PeerJS: new Peer({ config: { iceServers } })
  ```

- [Metered Open Relay](https://www.metered.ca/tools/openrelay/): a free monthly
  allowance, easy to start with.

To check which way a connection went, look at the selected candidate pair in
`pc.getStats()`: a `relay` candidate means the data goes through TURN.

## Limits

- With the default `storage: 'memory'`, a received file is kept in memory until the
  transfer ends, so very large files (above roughly 1 GB) can be too much for phones.
  Use `storage: 'auto'` for big files.
- Channels must be **reliable and ordered** (the WebRTC default).
- Both sides must use this library: it uses a small message format of JSON control
  messages (`meta`, `end`, `got`, `abort`) plus binary chunks.

## Example

[`example/index.html`](example/index.html) sends files between two browser tabs on the
same computer, with no server at all.

## Tests

```bash
npm install --no-save playwright
npx playwright install chromium
npm test
```

Runs a real WebRTC connection in headless Chromium, sends files both ways and checks every
byte arrived unchanged, including the disk storage and its fallback. To use a Chrome you
already have installed, set `CHROME_PATH=/path/to/chrome`. The tests also run on GitHub
for every push and pull request.

## License

MIT
