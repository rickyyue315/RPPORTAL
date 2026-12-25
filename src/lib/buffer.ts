/**
 * Convert an ExcelJS/pg binary result into a Node Buffer without copying when
 * the value is already a Buffer.
 */
export function toNodeBuffer(data: Buffer | ArrayBuffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(data);
}
