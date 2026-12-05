# datachannel-file-transfer

Send files between two browsers over a WebRTC `RTCDataChannel`.

- Works in both directions on the same channel
- Splits big files into chunks and reads them from disk a piece at a time
- Backpressure: waits when the channel's buffer is full, so large files don't crash the tab
- Progress events for sending and receiving
- `sendFile()` resolves only when the other side has the whole file
- Zero dependencies, about 250 lines, ES module with TypeScript types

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
  import { createFileTransfer } from 'https://cdn.jsdelivr.net/npm/datachannel-file-transfer@0.1.0/index.js';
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

## API

### `createFileTransfer(channel, options?)`

| option | default | |
|---|---|---|
| `onIncoming(info)` | | a file started arriving: `{ id, name, size, type }` |
| `onFile(file, info)` | | a file fully arrived |
| `onProgress(p)` | | `{ id, name, direction: 'send' \| 'receive', bytes, total }` |
| `onError(err, info?)` | | a send or receive failed |
| `chunkSize` | 64 KiB | bytes per channel message |
| `readSize` | 1 MiB | bytes read from disk at once |
| `bufferHigh` | 8 MiB | pause sending above this many queued bytes |
| `bufferLow` | 1 MiB | resume below this |

Returns:

- `sendFile(file)` → `Promise<void>`: queues a `File` or `Blob`; files go one at a time in order
- `sendFiles(files)` → `Promise<void[]>`
- `busy`: `true` while anything is sending or arriving
- `destroy()`: stop listening (does not close the channel)

## Limits

- A received file is kept in memory until the transfer ends, so very large files
  (above roughly 1 GB) can be too much for phones.
- Channels must be **reliable and ordered** (the WebRTC default).
- Both sides must use this library: it uses a small message format of JSON control
  messages (`meta`, `end`, `got`, `abort`) plus binary chunks.

## Example

[`example/index.html`](example/index.html) sends files between two browser tabs on the
same computer, with no server at all.

## Tests

```bash
npm install --no-save playwright
npm test
```

Runs a real WebRTC connection in headless Chromium, sends files both ways and checks every
byte arrived unchanged.

## License

MIT
