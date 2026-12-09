# Changelog

## 0.3.1

The first release that contains the 0.3.0 changes below. Version 0.3.0 on npm was
published by mistake from an older copy and contains the same code as 0.2.0.

## 0.3.0

### Added
- `storage: 'auto'` option: big incoming files are written to disk (the Origin
  Private File System) while they arrive, instead of being collected in memory.
  Falls back to memory where disk storage isn't available.
- `diskThreshold` option: the smallest file size that goes to disk (default 1 MiB).
- `clearStoredFiles()`: deletes all files stored on disk. Leftovers older than
  24 hours are also removed automatically.
- `onFile` info now includes `stored: 'memory' | 'disk'`.
- New `fail` message: when the receiver gets every byte but can't save the file,
  the sender's `sendFile()` promise rejects instead of waiting.
- README: how to connect phones on different networks with a TURN relay.
- Tests for disk storage, fallback and cleanup, run on GitHub Actions.

### Compatible
- The default stays `storage: 'memory'`, so existing code works unchanged.
- Version 0.2.0 peers ignore the new `fail` message, so mixed versions still
  transfer files.

## 0.2.0 and earlier

See the [commit history](https://github.com/besimobai/datachannel-file-transfer/commits/main).
