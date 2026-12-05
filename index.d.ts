export interface FileInfo {
  id: number;
  name: string;
  size: number;
  type: string;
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
  onFile?: (file: File | Blob, info: FileInfo) => void;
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
export default createFileTransfer;
