// Runs the library in headless Chromium over a real WebRTC connection
// between two RTCPeerConnections and checks every byte arrives unchanged.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const lib = readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8');
const server = createServer((req, res) => {
  if (req.url === '/index.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(lib); }
  else { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>t</title>'); }
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = 'http://127.0.0.1:' + server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.error('page error:', e.message));
await page.goto(base + '/');

let failed = 0;
async function check(name, fn) {
  try {
    const out = await page.evaluate(fn);
    console.log('ok  ', name, out ?? '');
  } catch (e) {
    failed++;
    console.log('FAIL', name, '\n     ', e.message.split('\n')[0]);
  }
}

// Shared setup inside the page
await page.evaluate(async () => {
  const { createFileTransfer } = await import('/index.js');
  window.createFileTransfer = createFileTransfer;
  window.connect = async () => {
    const a = new RTCPeerConnection(), b = new RTCPeerConnection();
    a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
    b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
    const chA = a.createDataChannel('f');
    const chB = await new Promise((resolve) => {
      b.ondatachannel = (e) => resolve(e.channel);
      (async () => {
        await a.setLocalDescription(await a.createOffer());
        await b.setRemoteDescription(a.localDescription);
        await b.setLocalDescription(await b.createAnswer());
        await a.setRemoteDescription(b.localDescription);
      })();
    });
    if (chB.readyState !== 'open') await new Promise((r) => chB.addEventListener('open', r, { once: true }));
    return { a, b, chA, chB };
  };
  window.randomBlob = (size) => {
    const parts = [];
    for (let left = size; left > 0; left -= 65536) {
      const p = new Uint8Array(Math.min(65536, left));
      crypto.getRandomValues(p);
      parts.push(p);
    }
    return new Blob(parts);
  };
  window.digest = async (blob) => {
    const h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(h), (x) => x.toString(16).padStart(2, '0')).join('');
  };
});

await check('sends a 40 MB file byte for byte, with progress', async () => {
  const { chA, chB } = await connect();
  const got = [];
  let lastRecv = 0, progressEvents = 0;
  const rx = createFileTransfer(chB, {
    onFile: (f, info) => got.push({ f, info }),
    onProgress: (p) => { if (p.direction === 'receive') { progressEvents++; lastRecv = p.bytes; } }
  });
  const tx = createFileTransfer(chA);
  const blob = new File([randomBlob(40 * 1024 * 1024)], 'video.mp4', { type: 'video/mp4' });
  await tx.sendFile(blob);
  if (got.length !== 1) throw new Error('expected 1 file, got ' + got.length);
  if (got[0].info.name !== 'video.mp4' || got[0].f.type !== 'video/mp4') throw new Error('wrong name/type');
  if (await digest(got[0].f) !== await digest(blob)) throw new Error('content differs');
  if (lastRecv !== blob.size || progressEvents < 10) throw new Error('progress not reported');
  if (tx.busy || rx.busy) throw new Error('still busy');
  return progressEvents + ' progress events';
});

await check('sends in both directions at the same time, in order', async () => {
  const { chA, chB } = await connect();
  const atA = [], atB = [];
  const ta = createFileTransfer(chA, { onFile: (f) => atA.push(f) });
  const tb = createFileTransfer(chB, { onFile: (f) => atB.push(f) });
  const fromA = [1, 2, 3].map((i) => new File([randomBlob(i * 300000)], 'a' + i));
  const fromB = [new File([randomBlob(5e6)], 'b1'), new File([], 'empty.txt')];
  await Promise.all([ta.sendFiles(fromA), tb.sendFiles(fromB)]);
  if (atB.map((f) => f.name).join() !== 'a1,a2,a3') throw new Error('B got ' + atB.map((f) => f.name));
  if (atA.map((f) => f.name).join() !== 'b1,empty.txt') throw new Error('A got ' + atA.map((f) => f.name));
  for (let i = 0; i < 3; i++) if (await digest(atB[i]) !== await digest(fromA[i])) throw new Error('a' + (i + 1) + ' differs');
  if (atA[1].size !== 0) throw new Error('empty file not empty');
});

await check('cleans file names from the other side', async () => {
  const { chA, chB } = await connect();
  let name;
  createFileTransfer(chB, { onFile: (f, info) => { name = info.name; } });
  await createFileTransfer(chA).sendFile(new File(['x'], '../../etc/passwd'));
  if (name.includes('/')) throw new Error('name kept a slash: ' + name);
  return name;
});

await check('rejects pending sends when the channel closes', async () => {
  const { chA, chB, b } = await connect();
  const errors = [];
  createFileTransfer(chB, { onError: (e, info) => errors.push(info.direction) });
  const tx = createFileTransfer(chA);
  const p = tx.sendFile(randomBlob(60 * 1024 * 1024));
  setTimeout(() => b.close(), 50);
  const result = await p.then(() => 'resolved', (e) => 'rejected: ' + e.message);
  if (!result.startsWith('rejected')) throw new Error(result);
  return result;
});

await check('works when attached before the channel opens', async () => {
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
  const chA = a.createDataChannel('f');
  const tx = createFileTransfer(chA);
  const sent = tx.sendFile(new File(['hello'], 'early.txt'));   // channel still "connecting"
  let got;
  b.ondatachannel = (e) => createFileTransfer(e.channel, { onFile: (f) => { got = f; } });
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(await b.createAnswer());
  await a.setRemoteDescription(b.localDescription);
  await sent;
  if (await got.text() !== 'hello') throw new Error('wrong content');
});

await browser.close();
server.close();
console.log(failed ? `\n${failed} test(s) failed` : '\nall tests passed');
process.exit(failed ? 1 : 0);
