import { Console } from 'node:console';
import type { Writable } from 'node:stream';

/** Prefix LF-delimited text without decoding or buffering partial lines. */
export function timestampWrites(stream: Pick<Writable, 'write'>): void {
  const write = stream.write.bind(stream);
  let atLineStart = true;

  stream.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding)
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const parts: Buffer[] = [];

    for (let offset = 0; offset < bytes.length;) {
      const newline = bytes.indexOf(0x0a, offset);
      const end = newline < 0 ? bytes.length : newline + 1;
      if (atLineStart) parts.push(Buffer.from(`${new Date().toISOString()} `));
      parts.push(bytes.subarray(offset, end));
      atLineStart = newline >= 0;
      offset = end;
    }

    // Keep a single underlying write per call so its return value and callback
    // still describe the entire chunk, including any prefixes.
    const output = parts.length > 1 ? Buffer.concat(parts) : chunk;
    return encoding === undefined
      ? write(output, typeof encodingOrCallback === 'function' ? encodingOrCallback : callback)
      : write(output, encoding, callback);
  };
}

/** Only text commands may opt in; the CLI runs one command per process. */
export function enableDiagnosticTimestamps(): void {
  timestampWrites(process.stdout);
  timestampWrites(process.stderr);
  // Bun's global console writes directly to the file descriptors. A Console
  // bound to the process streams also captures diagnostics from engine modules.
  if (process.versions.bun) globalThis.console = new Console(process.stdout, process.stderr);
}
