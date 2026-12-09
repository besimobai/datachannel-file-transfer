export interface FileInfo {
  id: number;
  name: string;
  size: number;
  type: string;
}

export interface ReceivedFileInfo extends FileInfo {
  /** Where the received file is kept: in memory, or on disk (OPFS) with `storage: 'auto'`. */
  stored: 'memory' | 'disk';
}

export interface Progress {
  id: number;
  name: string;
  direction: 'send' | 'receive';
  bytes: number;
  total: number;
}

export interface TransferOptions {
  /** A file has started arriving. */
  onIncoming?: (info: FileInfo) => void;
  /** A file has fully arrived. */
  onFile?: (file: File | Blob, info: ReceivedFileInfo) => void;
  onProgress?: (progress: Progress) => void;
  onError?: (error: Error, info?: { id: number; name: string; direction: 'send' | 'receive' }) => void;
  /** Bytes per data-channel message. Default 65536. */
  chunkSize?: number;
  /** Bytes read from disk at once. Default 1 MiB. */
  readSize?: number;
  /** Pause sending above this many queued bytes. Default 8 MiB. */
  bufferHigh?: number;
  /** Resume sending below this many queued bytes. Default 1 MiB. */
  bufferLow?: number;
  /**
   * Where incoming files are kept while they arrive. Default 'memory'.
   * 'auto' writes files of at least `diskThreshold` bytes to disk (the Origin
   * Private File System) as they arrive, and falls back to memory where that
   * isn't supported.
   */
  storage?: 'memory' | 'auto';
  /** With `storage: 'auto'`, files at least this big go to disk. Default 1 MiB. */
  diskThreshold?: number;
}

export interface FileTransfer {
  /** Resolves once the other side has received the whole file. */
  sendFile(file: File | Blob): Promise<void>;
  sendFiles(files: Iterable<File | Blob> | ArrayLike<File | Blob>): Promise<void[]>;
  /** True while files are being sent or received. */
  readonly busy: boolean;
  /** Stop listening to the channel. Does not close the channel. */
  destroy(): void;
}

export function createFileTransfer(channel: RTCDataChannel, options?: TransferOptions): FileTransfer;

/**
 * Delete every file stored on disk by `storage: 'auto'`. Files you still hold
 * as File objects can no longer be read afterwards. Leftovers older than 24
 * hours are also removed automatically.
 */
export function clearStoredFiles(): Promise<void>;
export default createFileTransfer;
