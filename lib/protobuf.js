'use strict';

// The small part of Protocol Buffers that ESPHome's native API uses. Messages are described by
// field number at the call site, so the app needs no protobuf dependency.

function encodeVarint(value) {
  let rest = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  do {
    let byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (rest > 0n);
  return Buffer.from(bytes);
}

/**
 * Read a varint. Returns null if the buffer ends before the varint does.
 * @returns {{ value: number, next: number } | null}
 */
function readVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;
  for (let i = offset; i < buffer.length; i++) {
    value |= BigInt(buffer[i] & 0x7f) << shift;
    if ((buffer[i] & 0x80) === 0) return { value: Number(value), next: i + 1 };
    shift += 7n;
    if (shift > 63n) throw new Error('Invalid varint');
  }
  return null;
}

const WIRE_TYPES = {
  uint: 0, bool: 0, string: 2, message: 2, fixed32: 5, float: 5,
};

/**
 * Encode a message from [field number, type, value] entries.
 * @param {Array<[number, 'uint'|'bool'|'string'|'message'|'fixed32'|'float', any]>} fields
 */
function encode(fields) {
  const parts = [];
  for (const [number, type, value] of fields) {
    parts.push(encodeVarint(number * 8 + WIRE_TYPES[type]));
    if (type === 'uint') {
      parts.push(encodeVarint(value));
    } else if (type === 'bool') {
      parts.push(encodeVarint(value ? 1 : 0));
    } else if (type === 'fixed32') {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32LE(value >>> 0);
      parts.push(bytes);
    } else if (type === 'float') {
      const bytes = Buffer.alloc(4);
      bytes.writeFloatLE(value);
      parts.push(bytes);
    } else {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
      parts.push(encodeVarint(bytes.length), bytes);
    }
  }
  return Buffer.concat(parts);
}

/** A decoded message. A field that was not sent reads as its proto3 default. */
class Message {
  constructor(buffer) {
    this.fields = new Map();
    let offset = 0;
    while (offset < buffer.length) {
      const tag = readVarint(buffer, offset);
      if (!tag) throw new Error('Truncated message');
      offset = tag.next;
      const number = Math.floor(tag.value / 8);
      const wireType = tag.value % 8;
      let value;
      if (wireType === 0) {
        const varint = readVarint(buffer, offset);
        if (!varint) throw new Error('Truncated message');
        value = varint.value;
        offset = varint.next;
      } else {
        let length;
        if (wireType === 1) {
          length = 8;
        } else if (wireType === 5) {
          length = 4;
        } else if (wireType === 2) {
          const size = readVarint(buffer, offset);
          if (!size) throw new Error('Truncated message');
          length = size.value;
          offset = size.next;
        } else {
          throw new Error(`Unsupported wire type ${wireType}`);
        }
        if (offset + length > buffer.length) throw new Error('Truncated message');
        value = buffer.subarray(offset, offset + length);
        offset += length;
      }
      if (!this.fields.has(number)) this.fields.set(number, []);
      this.fields.get(number).push(value);
    }
  }

  _last(number) {
    const values = this.fields.get(number);
    return values ? values[values.length - 1] : undefined;
  }

  uint(number) {
    return this._last(number) ?? 0;
  }

  bool(number) {
    return this.uint(number) !== 0;
  }

  string(number) {
    return this._last(number)?.toString('utf8') ?? '';
  }

  strings(number) {
    return (this.fields.get(number) ?? []).map((value) => value.toString('utf8'));
  }

  messages(number) {
    return (this.fields.get(number) ?? []).map((value) => new Message(value));
  }

  fixed32(number) {
    return this._last(number)?.readUInt32LE(0) ?? 0;
  }

  float(number) {
    return this._last(number)?.readFloatLE(0) ?? 0;
  }
}

module.exports = {
  Message, encode, encodeVarint, readVarint,
};
