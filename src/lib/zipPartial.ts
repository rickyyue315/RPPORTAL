import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_EOCD_SEARCH = 65_557; // 22-byte EOCD + max 65,535-byte comment
const ZIP64_SENTINEL_32 = 0xffffffff;
const ZIP64_SENTINEL_16 = 0xffff;

export class ZipPartialUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipPartialUnsupportedError';
  }
}

export class ZipPartialInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipPartialInvalidError';
  }
}

export interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface ZipPartialArchive {
  entryNames(): string[];
  hasEntry(name: string): boolean;
  getEntry(name: string): ZipEntryMeta | undefined;
  readEntryBuffer(name: string, maxBytes: number): Promise<Buffer | null>;
  readEntryUtf8(name: string, maxBytes?: number): Promise<string | null>;
  openEntryStream(name: string): Promise<Readable | null>;
  close(): Promise<void>;
}

interface ByteReader {
  size: number;
  readRange(offset: number, length: number): Promise<Buffer>;
  createRangeStream(offset: number, length: number): Readable;
  close(): Promise<void>;
}

async function openByteReader(input: string | Buffer): Promise<ByteReader> {
  if (Buffer.isBuffer(input)) {
    return {
      size: input.length,
      async readRange(offset: number, length: number): Promise<Buffer> {
        if (offset < 0 || length < 0 || offset + length > input.length) {
          throw new ZipPartialInvalidError('ZIP range out of bounds');
        }
        return input.subarray(offset, offset + length);
      },
      createRangeStream(offset: number, length: number): Readable {
        if (length === 0) return Readable.from([]);
        if (offset < 0 || length < 0 || offset + length > input.length) {
          throw new ZipPartialInvalidError('ZIP range out of bounds');
        }
        return Readable.from([input.subarray(offset, offset + length)]);
      },
      async close(): Promise<void> {
        // nothing to close for Buffer
      },
    };
  }

  let handle: FileHandle;
  try {
    handle = await open(input, 'r');
  } catch (err) {
    throw new ZipPartialInvalidError(
      err instanceof Error ? err.message : 'Unable to open ZIP file',
    );
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => undefined);
  };

  try {
    const st = await handle.stat();
    const size = st.size;
    return {
      size,
      async readRange(offset: number, length: number): Promise<Buffer> {
        if (offset < 0 || length < 0 || offset + length > size) {
          throw new ZipPartialInvalidError('ZIP range out of bounds');
        }
        if (length === 0) return Buffer.alloc(0);
        const buf = Buffer.allocUnsafe(length);
        let readTotal = 0;
        while (readTotal < length) {
          const { bytesRead } = await handle.read(
            buf,
            readTotal,
            length - readTotal,
            offset + readTotal,
          );
          if (bytesRead === 0) {
            throw new ZipPartialInvalidError('Unexpected EOF while reading ZIP');
          }
          readTotal += bytesRead;
        }
        return buf;
      },
      createRangeStream(offset: number, length: number): Readable {
        if (length === 0) return Readable.from([]);
        if (offset < 0 || length < 0 || offset + length > size) {
          throw new ZipPartialInvalidError('ZIP range out of bounds');
        }
        return createReadStream(input, { start: offset, end: offset + length - 1 });
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function openZipSource(input: string | Buffer): Promise<ZipPartialArchive> {
  const reader = await openByteReader(input);
  try {
    if (reader.size < 22) {
      throw new ZipPartialInvalidError('File is too small to be a valid ZIP');
    }

    const tailLen = Math.min(reader.size, MAX_EOCD_SEARCH);
    const tailOffset = reader.size - tailLen;
    const tail = await reader.readRange(tailOffset, tailLen);

    let eocdPos = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) !== EOCD_SIG) continue;
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tail.length) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) {
      throw new ZipPartialInvalidError('Missing ZIP End of Central Directory');
    }

    const totalEntries16 = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);

    if (
      totalEntries16 === ZIP64_SENTINEL_16
      || cdSize === ZIP64_SENTINEL_32
      || cdOffset === ZIP64_SENTINEL_32
    ) {
      throw new ZipPartialUnsupportedError('ZIP64 archive is not supported by partial reader');
    }
    if (cdOffset + cdSize > reader.size) {
      throw new ZipPartialInvalidError('ZIP Central Directory exceeds file size');
    }

    const cdBuf = await reader.readRange(cdOffset, cdSize);
    const entries = new Map<string, ZipEntryMeta>();
    let pos = 0;

    while (pos + 46 <= cdBuf.length) {
      if (cdBuf.readUInt32LE(pos) !== CD_SIG) {
        throw new ZipPartialInvalidError('Invalid ZIP Central Directory entry signature');
      }
      const compressionMethod = cdBuf.readUInt16LE(pos + 10);
      const compressedSize = cdBuf.readUInt32LE(pos + 20);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      if (
        compressedSize === ZIP64_SENTINEL_32
        || uncompressedSize === ZIP64_SENTINEL_32
        || localHeaderOffset === ZIP64_SENTINEL_32
      ) {
        throw new ZipPartialUnsupportedError('ZIP64 entry is not supported by partial reader');
      }

      const nameEnd = pos + 46 + nameLen;
      const nextPos = nameEnd + extraLen + commentLen;
      if (nextPos > cdBuf.length) {
        throw new ZipPartialInvalidError('Truncated ZIP Central Directory entry');
      }

      const name = cdBuf.toString('utf8', pos + 46, nameEnd);
      entries.set(name, {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      pos = nextPos;
    }

    const locateEntryDataOffset = async (entry: ZipEntryMeta): Promise<number> => {
      if (entry.localHeaderOffset + 30 > reader.size) {
        throw new ZipPartialInvalidError(`Local file header out of bounds for ${entry.name}`);
      }
      const lfh = await reader.readRange(entry.localHeaderOffset, 30);
      if (lfh.readUInt32LE(0) !== LFH_SIG) {
        throw new ZipPartialInvalidError(`Invalid local file header for ${entry.name}`);
      }
      const nameLen = lfh.readUInt16LE(26);
      const extraLen = lfh.readUInt16LE(28);
      const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;
      if (dataOffset + entry.compressedSize > reader.size) {
        throw new ZipPartialInvalidError(`Entry data out of bounds for ${entry.name}`);
      }
      return dataOffset;
    };

    const openEntryStream = async (name: string): Promise<Readable | null> => {
      const entry = entries.get(name);
      if (!entry) return null;
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new ZipPartialUnsupportedError(
          `Unsupported ZIP compression method ${entry.compressionMethod} for ${name}`,
        );
      }
      const dataOffset = await locateEntryDataOffset(entry);
      const rawStream = reader.createRangeStream(dataOffset, entry.compressedSize);
      if (entry.compressionMethod === 0) return rawStream;

      const inflate = createInflateRaw();
      const out = new PassThrough();
      const forwardError = (err: Error) => {
        if (!out.destroyed) out.destroy(err);
        if (!rawStream.destroyed) rawStream.destroy();
        if (!inflate.destroyed) inflate.destroy();
      };
      rawStream.on('error', forwardError);
      inflate.on('error', forwardError);
      out.on('close', () => {
        if (!rawStream.destroyed) rawStream.destroy();
        if (!inflate.destroyed) inflate.destroy();
      });
      rawStream.pipe(inflate).pipe(out);
      return out;
    };

    const readEntryBuffer = async (name: string, maxBytes: number): Promise<Buffer | null> => {
      const entry = entries.get(name);
      if (!entry) return null;
      if (entry.compressionMethod === 0) {
        if (entry.compressedSize > maxBytes) {
          throw new Error('ZIP_ENTRY_TOO_LARGE');
        }
        const dataOffset = await locateEntryDataOffset(entry);
        return reader.readRange(dataOffset, entry.compressedSize);
      }
      if (entry.compressionMethod !== 8) {
        throw new ZipPartialUnsupportedError(
          `Unsupported ZIP compression method ${entry.compressionMethod} for ${name}`,
        );
      }

      const stream = await openEntryStream(name);
      if (!stream) return null;
      return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          stream.destroy();
          reject(err);
        };
        stream.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            fail(new Error('ZIP_ENTRY_TOO_LARGE'));
            return;
          }
          chunks.push(buf);
        });
        stream.on('error', (err) => fail(err));
        stream.on('end', () => {
          if (settled) return;
          settled = true;
          resolve(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total));
        });
      });
    };

    return {
      entryNames: () => [...entries.keys()],
      hasEntry: (name: string) => entries.has(name),
      getEntry: (name: string) => entries.get(name),
      readEntryBuffer,
      async readEntryUtf8(name: string, maxBytes = 20 * 1024 * 1024): Promise<string | null> {
        const buf = await readEntryBuffer(name, maxBytes);
        return buf ? buf.toString('utf8') : null;
      },
      openEntryStream,
      close: () => reader.close(),
    };
  } catch (err) {
    await reader.close();
    throw err;
  }
}

export async function hashFileContentAsync(input: string | Buffer): Promise<string> {
  if (Buffer.isBuffer(input)) {
    return createHash('sha256').update(input).digest('hex');
  }
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(input);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
