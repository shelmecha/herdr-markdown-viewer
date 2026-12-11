const DAMAGED = "Parquet data is damaged";
const FOOTER = "Parquet footer is damaged";
const ENCRYPTED = "Encrypted Parquet files are not supported";
const CODECS = ["UNCOMPRESSED", "SNAPPY", "GZIP", "LZO", "BROTLI", "LZ4", "ZSTD", "LZ4_RAW"];
const PHYSICAL = ["bool", "int32", "int64", "timestamp", "float", "double", "binary", "binary"];
const HEX = Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(2, "0"));

function check(condition) {
  if (!condition) throw new Error(DAMAGED);
}

function utf8(bytes) {
  let result = "";
  let units = [];
  let index = 0;
  while (index < bytes.length) {
    const start = index;
    while (index < bytes.length && bytes[index] < 128 && index - start < 8192) index++;
    if (index !== start) {
      if (units.length) result += String.fromCharCode.apply(null, units);
      units = [];
      result += String.fromCharCode.apply(null, bytes.subarray(start, index));
      continue;
    }
    const lead = bytes[index++];
    let point = 0xfffd;
    const size = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3
      : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    if (size) {
      let candidate = lead & (0x7f >> size);
      let part = 1;
      for (; part < size && index < bytes.length; part++) {
        const next = bytes[index];
        if (next < 0x80 || next > 0xbf) break;
        if (part === 1 && ((lead === 0xe0 && next < 0xa0) || (lead === 0xed && next > 0x9f)
          || (lead === 0xf0 && next < 0x90) || (lead === 0xf4 && next > 0x8f))) break;
        candidate = (candidate << 6) | (next & 63);
        index++;
      }
      if (part === size) point = candidate;
    }
    if (point > 0xffff) {
      point -= 0x10000;
      units.push(0xd800 + (point >> 10), 0xdc00 + (point & 1023));
    } else {
      units.push(point);
    }
    if (units.length >= 8191) {
      result += String.fromCharCode.apply(null, units);
      units = [];
    }
  }
  return result + String.fromCharCode.apply(null, units);
}

class Cursor {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }

  take(size) {
    const end = this.pos + size;
    check(Number.isSafeInteger(size) && size >= 0 && end <= this.bytes.length);
    const part = this.bytes.subarray(this.pos, end);
    this.pos = end;
    return part;
  }

  byte() {
    check(this.pos < this.bytes.length);
    return this.bytes[this.pos++];
  }

  u32() {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28) check(byte <= 15);
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error(DAMAGED);
  }

  u64() {
    let value = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = this.byte();
      if (shift === 63n) check(byte <= 1);
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw new Error(DAMAGED);
  }

  i32() {
    const value = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return value;
  }
}

function zig32(value) {
  return (value >>> 1) ^ -(value & 1);
}

function zig64(value) {
  return (value >> 1n) ^ -(value & 1n);
}

// Compact protocol field IDs are local to each struct.
function compactStruct(cursor, depth = 0) {
  check(depth < 64);
  const fields = [];
  let id = 0;
  for (;;) {
    const header = cursor.byte();
    if (header === 0) return fields;
    const delta = header >>> 4;
    id = delta ? id + delta : zig32(cursor.u32());
    const type = header & 15;
    const value = type === 1 || type === 2 ? type === 1 : compactValue(cursor, type, depth + 1);
    if (id > 0 && id <= 64) fields[id] = value;
  }
}

function compactValue(cursor, type, depth) {
  check(depth < 64);
  switch (type) {
    case 1:
    case 2: {
      const value = cursor.byte();
      check(value === 1 || value === 2);
      return value === 1;
    }
    case 3: return cursor.byte();
    case 4:
    case 5: return zig32(cursor.u32());
    case 6: return zig64(cursor.u64());
    case 7: {
      const value = cursor.view.getFloat64(cursor.pos, true);
      cursor.pos += 8;
      return value;
    }
    case 8: return cursor.take(cursor.u32());
    case 9:
    case 10: {
      const header = cursor.byte();
      const size = header >>> 4 === 15 ? cursor.u32() : header >>> 4;
      check(size <= cursor.bytes.length - cursor.pos);
      const values = new Array(size);
      for (let i = 0; i < size; i++) values[i] = compactValue(cursor, header & 15, depth + 1);
      return values;
    }
    case 11: {
      const size = cursor.u32();
      if (!size) return null;
      const types = cursor.byte();
      check(size <= (cursor.bytes.length - cursor.pos) / 2);
      for (let i = 0; i < size; i++) {
        compactValue(cursor, types >>> 4, depth + 1);
        compactValue(cursor, types & 15, depth + 1);
      }
      return null;
    }
    case 12: return compactStruct(cursor, depth);
    case 13: return cursor.take(16);
    default: throw new Error(DAMAGED);
  }
}

export function snappyUncompress(bytes) {
  const cursor = new Cursor(bytes);
  const length = cursor.u32();
  // A copy can produce at most 64 bytes from a two-byte tag.
  check(length <= (bytes.length - cursor.pos) * 32);
  const result = new Uint8Array(length);
  let written = 0;
  while (cursor.pos < bytes.length) {
    const tag = cursor.byte();
    const kind = tag & 3;
    if (kind === 0) {
      let size = tag >>> 2;
      if (size >= 60) {
        const width = size - 59;
        size = 0;
        for (let i = 0; i < width; i++) size += cursor.byte() * 2 ** (8 * i);
      }
      size++;
      check(size <= length - written);
      result.set(cursor.take(size), written);
      written += size;
      continue;
    }
    const size = kind === 1 ? 4 + ((tag >>> 2) & 7) : 1 + (tag >>> 2);
    let offset = kind === 1 ? ((tag & 0xe0) << 3) | cursor.byte() : 0;
    if (kind !== 1) {
      const width = kind === 2 ? 2 : 4;
      for (let i = 0; i < width; i++) offset += cursor.byte() * 2 ** (8 * i);
    }
    check(offset > 0 && offset <= written && size <= length - written);
    // Seed one period, then double the initialized range for overlapping copies.
    const seed = Math.min(size, offset);
    result.copyWithin(written, written - offset, written - offset + seed);
    for (let copied = seed; copied < size; copied *= 2) {
      result.copyWithin(written + copied, written, written + Math.min(copied, size - copied));
    }
    written += size;
  }
  check(written === length);
  return result;
}

function numberSize(value) {
  const number = Number(value);
  check(Number.isSafeInteger(number) && number >= 0);
  return number;
}

function logicalType(fields) {
  const logical = fields[10] ?? [];
  const converted = fields[6];
  if (logical[1] || logical[4] || logical[12] || [0, 4, 19].includes(converted)) {
    return { type: "string" };
  }
  if (logical[2] || converted === 1) return { type: "map" };
  if (logical[3] || converted === 3) return { type: "list" };
  if (logical[5] || converted === 5) {
    const scale = logical[5]?.[1] ?? fields[7];
    const precision = logical[5]?.[2] ?? fields[8];
    check(Number.isInteger(scale) && scale >= 0 && scale <= precision && precision <= 32767);
    return { type: `decimal(${precision},${scale})`, scale };
  }
  if (logical[6] || converted === 6) return { type: "date" };
  const temporal = logical[7] ?? logical[8];
  if (temporal || (converted >= 7 && converted <= 10)) {
    const unit = temporal?.[2];
    const nanos = unit ? (unit[1] ? 1000000n : unit[2] ? 1000n : 1n)
      : converted === 7 || converted === 9 ? 1000000n : 1000n;
    return { type: logical[7] || (!temporal && converted <= 8) ? "time" : "timestamp", nanos };
  }
  if (logical[10] || (converted >= 11 && converted <= 18)) {
    const signed = logical[10]?.[2] ?? converted >= 15;
    const bits = logical[10]?.[1] ?? [8, 16, 32, 64][(converted - 11) % 4];
    check([8, 16, 32, 64].includes(bits));
    return { type: `${signed ? "" : "u"}int${bits}`, unsigned: !signed, bits };
  }
  if (logical[14]) return { type: "uuid" };
  if (logical[11]) return { type: "null" };
  return { type: PHYSICAL[fields[1]] ?? "struct" };
}

function parseSchema(elements) {
  let position = 0;
  const leaves = [];

  function visit(parentPath, definition, repetition, depth) {
    check(depth < 64 && position < elements.length);
    const fields = elements[position++];
    const physical = fields[1];
    const mode = depth === 0 ? 0 : fields[3];
    check(mode === 0 || mode === 1 || mode === 2);
    const node = {
      ...logicalType(fields), name: utf8(fields[4]), physical, width: fields[2], mode,
      def: definition + (mode === 0 ? 0 : 1), rep: repetition + (mode === 2 ? 1 : 0),
      children: [],
    };
    const path = depth ? [...parentPath, node] : parentPath;
    const count = numberSize(fields[5] ?? 0);
    check(count <= elements.length - position);
    if (physical !== undefined) {
      check(depth > 0 && count === 0 && PHYSICAL[physical] !== undefined);
      if (physical === 7) check(Number.isInteger(node.width) && node.width > 0);
      leaves.push({ node, path });
    } else {
      for (let i = 0; i < count; i++) node.children.push(visit(path, node.def, node.rep, depth + 1));
    }
    if (node.type === "list" || node.type === "map") {
      check(node.children.length === 1 && node.children[0].mode === 2);
    }
    return node;
  }

  const root = visit([], 0, 0, 0);
  check(position === elements.length);
  return { fields: root.children, leaves };
}

function listElement(node) {
  const repeated = node.children[0];
  if (repeated.physical !== undefined || repeated.children.length !== 1
    || repeated.name === "array" || repeated.name === node.name + "_tuple") return repeated;
  return repeated.children[0];
}

function displayType(node, includeRepeated = true) {
  if (includeRepeated && node.mode === 2) return `list<${displayType(node, false)}>`;
  if (node.type === "list") {
    const element = listElement(node);
    return `list<${displayType(element, element !== node.children[0])}>`;
  }
  return node.type;
}

function hex(bytes) {
  let result = "";
  for (let i = 0; i < Math.min(32, bytes.length); i++) result += HEX[bytes[i]];
  return result;
}

function signedBytes(bytes) {
  check(bytes.length > 0);
  let value = bytes[0] & 128 ? -1n : 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function decimal(value, scale) {
  const amount = typeof value === "object" ? signedBytes(value) : BigInt(value);
  const digits = (amount < 0n ? -amount : amount).toString().padStart(scale + 1, "0");
  return (amount < 0n ? "-" : "") + (scale ? digits.slice(0, -scale) + "." + digits.slice(-scale) : digits);
}

function temporalText(nanos, timeOnly) {
  const billion = 1000000000n;
  let seconds = nanos / billion;
  let fraction = nanos % billion;
  if (fraction < 0n) {
    seconds--;
    fraction += billion;
  }
  const iso = new Date(Number(seconds) * 1000).toISOString();
  const whole = timeOnly ? iso.slice(-13, -5) : iso.slice(0, -5).replace("T", " ");
  return whole + (fraction ? "." + fraction.toString().padStart(9, "0").replace(/0+$/, "") : "");
}

function convert(node, value) {
  if (node.scale !== undefined) return decimal(value, node.scale);
  if (node.type === "date") return new Date(value * 86400000).toISOString().split("T")[0];
  if (node.nanos !== undefined) return temporalText(BigInt(value) * node.nanos, node.type === "time");
  if (node.unsigned) value = BigInt.asUintN(node.bits, BigInt(value));
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value.toString();
  }
  if (node.physical === 3) {
    const view = new DataView(value.buffer, value.byteOffset, 12);
    const day = BigInt(view.getUint32(8, true)) - 2440588n;
    return temporalText(day * 86400000000000n + view.getBigUint64(0, true), false);
  }
  if (node.type === "string") return utf8(value);
  if (node.type === "uuid") {
    check(value.length === 16);
    const digits = hex(value);
    return [digits.slice(0, 8), digits.slice(8, 12), digits.slice(12, 16),
      digits.slice(16, 20), digits.slice(20)].join("-");
  }
  if (node.type === "binary") return "0x" + hex(value) + (value.length > 32 ? "…" : "");
  if (node.type === "null") return null;
  return value;
}
function bitWidth(maximum) {
  return 32 - Math.clz32(maximum);
}

// Parquet hybrid and delta streams pack least-significant bits first.
function packed(bytes, bit, width) {
  let value = 0;
  let shift = 0;
  while (shift < width) {
    const offset = bit & 7;
    const take = Math.min(width - shift, 8 - offset);
    value += ((bytes[bit >>> 3] >>> offset) & ((1 << take) - 1)) * 2 ** shift;
    bit += take;
    shift += take;
  }
  return value;
}

function widePacked(bytes, bit, width) {
  const low = packed(bytes, bit, Math.min(32, width));
  return width <= 32 ? BigInt(low) : BigInt(low) | (BigInt(packed(bytes, bit + 32, width - 32)) << 32n);
}

function hybrid(cursor, width, count, maximum = 0xffffffff) {
  check(width <= 32);
  const values = new Uint32Array(count);
  let index = 0;
  while (index < count) {
    const header = cursor.u32();
    const run = header >>> 1;
    check(run > 0);
    if (header & 1) {
      const size = run * 8;
      check(size <= count - index + 7);
      const bytes = cursor.take(run * width);
      const end = Math.min(count, index + size);
      for (let bit = 0; index < end; index++, bit += width) {
        const value = packed(bytes, bit, width);
        check(value <= maximum);
        values[index] = value;
      }
    } else {
      check(run <= count - index);
      let value = 0;
      for (let byte = 0; byte < width; byte += 8) value += cursor.byte() * 2 ** byte;
      check(value <= maximum);
      values.fill(value, index, index + run);
      index += run;
    }
  }
  return values;
}

function readLevel(cursor, maximum, count, encoding, framed) {
  if (!maximum) return null;
  const width = bitWidth(maximum);
  if (encoding === 3) {
    const section = framed ? new Cursor(cursor.take(cursor.i32())) : cursor;
    return hybrid(section, width, count, maximum);
  }
  check(encoding === 4 && framed);
  const bytes = cursor.take(Math.ceil(width * count / 8));
  const values = new Uint32Array(count);
  let bit = 0;
  for (let i = 0; i < count; i++) {
    let value = 0;
    for (let j = 0; j < width; j++, bit++) {
      value = value * 2 + ((bytes[bit >>> 3] >>> (7 - (bit & 7))) & 1);
    }
    check(value <= maximum);
    values[i] = value;
  }
  return values;
}

function deltaIntegers(cursor, count, bits) {
  const block = cursor.u32();
  const miniblocks = cursor.u32();
  const total = cursor.u32();
  const first = zig64(cursor.u64());
  const perMini = block / miniblocks;
  check(total === count && block > 0 && block % 128 === 0 && Number.isInteger(perMini)
    && perMini > 0 && perMini % 32 === 0);
  const values = new Array(count);
  if (!count) return values;
  let value = BigInt.asIntN(bits, first);
  values[0] = bits === 32 ? Number(value) : value;
  let index = 1;
  while (index < count) {
    const minimum = zig64(cursor.u64());
    const widths = cursor.take(miniblocks);
    for (const width of widths) {
      if (index === count) break;
      check(width <= bits);
      const bytes = cursor.take(width * perMini / 8);
      for (let i = 0; i < perMini && index < count; i++) {
        value = BigInt.asIntN(bits, value + minimum + widePacked(bytes, i * width, width));
        values[index++] = bits === 32 ? Number(value) : value;
      }
    }
  }
  return values;
}

function deltaLengths(cursor, count) {
  const lengths = deltaIntegers(cursor, count, 32);
  return lengths.map(length => cursor.take(length));
}

function deltaStrings(cursor, count, node) {
  const prefixes = deltaIntegers(cursor, count, 32);
  const suffixes = deltaLengths(cursor, count);
  let previous = new Uint8Array(0);
  return suffixes.map((suffix, index) => {
    const prefix = prefixes[index];
    check(prefix >= 0 && prefix <= previous.length);
    const size = prefix + suffix.length;
    if (node.physical === 7) check(size === node.width);
    if (prefix === 0) {
      previous = suffix;
    } else {
      const value = new Uint8Array(size);
      value.set(previous.subarray(0, prefix));
      value.set(suffix, prefix);
      previous = value;
    }
    return previous;
  });
}

function plain(cursor, node, count, start = 0, end = count) {
  const physical = node.physical;
  const width = [0, 4, 8, 12, 4, 8, 0, node.width][physical];
  const length = end - start;
  if (physical === 0) {
    const bytes = cursor.take(Math.ceil(count / 8));
    return Array.from({ length }, (_, i) => {
      const bit = start + i;
      return Boolean(bytes[bit >>> 3] & (1 << (bit & 7)));
    });
  }
  if (physical === 6) {
    check(count <= (cursor.bytes.length - cursor.pos) / 4);
    for (let i = 0; i < start; i++) cursor.take(cursor.i32());
    return Array.from({ length }, () => cursor.take(cursor.i32()));
  }
  const bytes = cursor.take(width * count).subarray(start * width, end * width);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (physical === 1) return Array.from({ length }, (_, i) => view.getInt32(i * 4, true));
  if (physical === 2) return Array.from({ length }, (_, i) => view.getBigInt64(i * 8, true));
  if (physical === 4) return Array.from({ length }, (_, i) => view.getFloat32(i * 4, true));
  if (physical === 5) return Array.from({ length }, (_, i) => view.getFloat64(i * 8, true));
  return Array.from({ length }, (_, i) => bytes.subarray(i * width, (i + 1) * width));
}

function byteStreamSplit(cursor, node, count) {
  const width = { 1: 4, 2: 8, 4: 4, 5: 8, 7: node.width }[node.physical];
  const streams = cursor.take(width * count);
  const bytes = new Uint8Array(streams.length);
  for (let lane = 0; lane < width; lane++) {
    const stream = streams.subarray(lane * count, (lane + 1) * count);
    for (let i = 0, target = lane; i < count; i++, target += width) bytes[target] = stream[i];
  }
  return plain(new Cursor(bytes), node, count);
}

function decodeValues(cursor, node, count, encoding, getDictionary) {
  if (!count) return [];
  switch (encoding) {
    case 0: return plain(cursor, node, count);
    case 2:
    case 8: {
      const dictionary = getDictionary();
      const indices = hybrid(cursor, cursor.byte(), count, dictionary.length - 1);
      return Array.from(indices, index => dictionary[index]);
    }
    case 3: {
      check(node.physical === 0);
      const values = hybrid(new Cursor(cursor.take(cursor.i32())), 1, count, 1);
      return Array.from(values, Boolean);
    }
    case 5:
      check(node.physical === 1 || node.physical === 2);
      return deltaIntegers(cursor, count, node.physical === 1 ? 32 : 64);
    case 6:
      check(node.physical === 6);
      return deltaLengths(cursor, count);
    case 7:
      check(node.physical === 6 || node.physical === 7);
      return deltaStrings(cursor, count, node);
    case 9: return byteStreamSplit(cursor, node, count);
    default: throw new Error("Unsupported Parquet encoding: " + encoding);
  }
}

function decoder(codec, codecs) {
  if (codec === 0) return bytes => bytes;
  if (codec === 1) return snappyUncompress;
  if (codec === 2 && typeof codecs.gzip === "function") return codecs.gzip;
  if (codec === 6 && typeof codecs.zstd === "function") return codecs.zstd;
  throw new Error("Unsupported compression: " + (CODECS[codec] ?? codec));
}

function inflate(decode, bytes, size) {
  const result = decode(bytes);
  check(result instanceof Uint8Array && result.length === size);
  return result;
}

function pageAt(cursor) {
  const header = compactStruct(cursor);
  const compressed = cursor.take(numberSize(header[3]));
  return { header, compressed, size: numberSize(header[2]) };
}

// Materialize the physical tree. Each leaf populates its own values and shares
// ancestor containers with its sibling leaves using repetition coordinates.
function putLeaf(record, path, indices, definition, value) {
  let parent = record;
  for (let i = 0; i < path.length; i++) {
    const node = path[i];
    const last = i === path.length - 1;
    const present = definition >= node.def;
    if (node.mode === 2) {
      const items = parent[node.name] ??= [];
      if (!present) return;
      const index = indices[node.rep];
      if (last) items[index] = value;
      else parent = items[index] ??= Object.create(null);
    } else if (last || !present) {
      parent[node.name] = present ? value : null;
      return;
    } else {
      parent = parent[node.name] ??= Object.create(null);
    }
  }
}

function project(node, value, includeRepeated = true) {
  if (value == null) return null;
  if (includeRepeated && node.mode === 2) return value.map(item => project(node, item, false));
  if (node.physical !== undefined) return value;
  if (node.type === "list") {
    const repeated = node.children[0];
    const element = listElement(node);
    return value[repeated.name].map(item => element === repeated
      ? project(element, item, false) : project(element, item[element.name]));
  }
  if (node.type === "map") {
    const repeated = node.children[0];
    const [key, item] = repeated.children;
    return value[repeated.name].map(pair => ({
      key: project(key, pair[key.name]),
      value: item ? project(item, pair[item.name]) : null,
    }));
  }
  return Object.fromEntries(node.children.map(child => [child.name, project(child, value[child.name])]));
}

function readColumn(bytes, chunk, leaf, codecs, rows, start, end, groupRows) {
  const { node, path } = leaf;
  const decode = decoder(chunk.codec, codecs);
  const cursor = new Cursor(bytes.subarray(chunk.offset, chunk.end));
  let dictionaryPage;
  let dictionary;
  function getDictionary() {
    if (!dictionary) {
      check(dictionaryPage);
      const { header, compressed, size } = dictionaryPage;
      check(header[7]?.[2] === 0 || header[7]?.[2] === 2);
      dictionary = plain(new Cursor(inflate(decode, compressed, size)), node, numberSize(header[7][1]));
    }
    return dictionary;
  }

  let row = -1;
  let seenValues = 0;
  const indices = new Uint32Array(node.rep + 1);
  while (cursor.pos < cursor.bytes.length && seenValues < chunk.numValues) {
    const page = pageAt(cursor);
    const { header, compressed, size } = page;
    const kind = header[1];
    if (kind === 2) {
      check(!dictionaryPage);
      dictionaryPage = page;
      continue;
    }
    if (kind !== 0 && kind !== 3) continue;
    const v2 = kind === 3;
    const details = header[v2 ? 8 : 5];
    check(details);
    const count = numberSize(details[1]);
    seenValues += count;
    check(seenValues <= chunk.numValues);
    let pageRows = v2 ? numberSize(details[3]) : node.rep ? null : count;
    if (pageRows !== null) {
      check(pageRows <= count && row + pageRows < groupRows);
      if (row + pageRows < start) {
        row += pageRows;
        continue;
      }
      if (row + 1 >= end) return;
    }

    let payload;
    let repetition;
    let definition;
    if (v2) {
      const repSize = numberSize(details[6]);
      const defSize = numberSize(details[5]);
      const levelSize = repSize + defSize;
      check(levelSize <= compressed.length && levelSize <= size);
      repetition = readLevel(new Cursor(compressed.subarray(0, repSize)), node.rep, count, 3, false);
      definition = readLevel(new Cursor(compressed.subarray(repSize, levelSize)), node.def, count, 3, false);
      const body = compressed.subarray(levelSize);
      payload = new Cursor(inflate(details[7] === false ? raw => raw : decode, body, size - levelSize));
    } else {
      payload = new Cursor(inflate(decode, compressed, size));
      repetition = readLevel(payload, node.rep, count, details[4], true);
      if (repetition) {
        pageRows = 0;
        for (const level of repetition) if (level === 0) pageRows++;
        check(row + pageRows < groupRows);
        if (row + pageRows < start) {
          row += pageRows;
          continue;
        }
        if (row + 1 >= end && repetition[0] === 0) return;
      }
      definition = readLevel(payload, node.def, count, details[3], true);
    }

    const encoding = details[v2 ? 4 : 2];
    const slicePlain = !node.rep && encoding === 0;
    const from = slicePlain ? Math.max(0, start - row - 1) : 0;
    const to = slicePlain ? Math.min(count, end - row - 1) : count;
    let nonNull = count;
    let valueFrom = from;
    let valueTo = to;
    if (definition) {
      nonNull = 0;
      valueFrom = 0;
      valueTo = 0;
      for (let i = 0; i < count; i++) {
        if (definition[i] !== node.def) continue;
        nonNull++;
        if (i < from) valueFrom++;
        if (i < to) valueTo++;
      }
    }
    if (v2) check(nonNull === count - details[2]);
    const values = slicePlain ? plain(payload, node, nonNull, valueFrom, valueTo)
      : decodeValues(payload, node, nonNull, encoding, getDictionary);
    let valueIndex = 0;
    const lastRow = row + pageRows;
    row += from;
    for (let i = from; i < to; i++) {
      const rep = repetition?.[i] ?? 0;
      if (rep === 0) row++;
      check(row >= 0);
      if (row >= end) return;
      const def = definition?.[i] ?? node.def;
      const raw = def === node.def ? values[valueIndex++] : null;
      if (row < start) continue;
      if (rep) indices[rep]++;
      indices.fill(0, rep + 1);
      const value = raw === null ? null : convert(node, raw);
      putLeaf(rows[row - start], path, indices, def, value);
    }
    if (slicePlain && row + 1 >= end) return;
    check(row === lastRow);
    if ((!node.rep || v2) && row + 1 >= end) return;
  }
  check(row + 1 >= end);
}

function magicAt(bytes, position, last) {
  return bytes[position] === 80 && bytes[position + 1] === 65 && bytes[position + 2] === 82
    && bytes[position + 3] === last;
}

function footerOf(bytes) {
  const end = bytes.length;
  if (magicAt(bytes, 0, 69)) throw new Error(ENCRYPTED);
  if (!magicAt(bytes, 0, 49)) throw new Error("Not a Parquet file");
  if (magicAt(bytes, end - 4, 69)) throw new Error(ENCRYPTED);
  if (end < 12 || !magicAt(bytes, end - 4, 49)) throw new Error(FOOTER);
  const length = new DataView(bytes.buffer, bytes.byteOffset, end).getUint32(end - 8, true);
  const position = end - 8 - length;
  if (position < 4) throw new Error(FOOTER);
  return position;
}

function metadata(bytes, footer) {
  const cursor = new Cursor(bytes.subarray(footer, bytes.length - 8));
  const file = compactStruct(cursor);
  if (file[8] || file[9]) throw new Error(ENCRYPTED);
  check(cursor.pos === cursor.bytes.length && Array.isArray(file[2]) && Array.isArray(file[4]));
  const { fields, leaves } = parseSchema(file[2]);
  const numRows = numberSize(file[3]);
  const paths = new Map(leaves.map((leaf, index) => [JSON.stringify(leaf.path.map(node => node.name)), index]));
  let first = 0;
  const groups = file[4].map(group => {
    const count = numberSize(group[3]);
    check(Array.isArray(group[1]) && group[1].length === leaves.length);
    const chunks = new Array(leaves.length);
    for (const chunk of group[1]) {
      if (chunk[8] || chunk[9]) throw new Error(ENCRYPTED);
      check(!chunk[1]?.length);
      const data = chunk[3];
      const index = paths.get(JSON.stringify(data[3].map(utf8)));
      check(index !== undefined && !chunks[index] && data[1] === leaves[index].node.physical);
      const offset = numberSize(data[11] ?? data[9]);
      const end = offset + numberSize(data[7]);
      const numValues = numberSize(data[5]);
      check((offset >= 4 || !numValues) && end <= footer && (!count || numValues >= count));
      chunks[index] = { offset, end, numValues, codec: data[4] };
    }
    const result = { first, count, chunks };
    first += count;
    return result;
  });
  check(first === numRows);
  const createdBy = file[6] ? utf8(file[6]) : null;
  return { fields, leaves, numRows, groups, createdBy };
}

export function openParquet(bytes, codecs = {}) {
  const footer = footerOf(bytes);
  let file;
  try {
    file = metadata(bytes, footer);
  } catch (error) {
    if (error.message === ENCRYPTED) throw error;
    throw new Error(FOOTER);
  }
  const { fields, leaves, numRows, groups, createdBy } = file;
  return {
    numRows,
    createdBy,
    columns: fields.map(node => ({ name: node.name, type: displayType(node) })),
    rowGroups: groups.map(group => ({ numRows: group.count })),
    readRows(start, count) {
      start = Math.trunc(start);
      const end = Math.min(start + Math.trunc(count), numRows);
      start = Math.max(start, 0);
      if (!(end > start)) return [];
      const result = [];
      // Find the first intersecting group without walking earlier groups.
      let lo = 0;
      let hi = groups.length;
      while (lo < hi) {
        const middle = Math.floor((lo + hi) / 2);
        const group = groups[middle];
        if (group.first + group.count <= start) lo = middle + 1;
        else hi = middle;
      }
      try {
        for (let i = lo; i < groups.length && groups[i].first < end; i++) {
          const group = groups[i];
          const from = Math.max(0, start - group.first);
          const to = Math.min(group.count, end - group.first);
          if (from === to) continue;
          const rows = Array.from({ length: to - from }, () => Object.create(null));
          for (let j = 0; j < leaves.length; j++) {
            readColumn(bytes, group.chunks[j], leaves[j], codecs, rows, from, to, group.count);
          }
          for (const row of rows) result.push(fields.map(field => project(field, row[field.name])));
        }
      } catch (error) {
        if (error instanceof RangeError || error instanceof TypeError) throw new Error(DAMAGED);
        throw error;
      }
      return result;
    },
  };
}

export function formatCell(value) {
  if (value == null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}
