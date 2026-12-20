// 极简 BSON 编解码：LightVela 的云存储文件通道（腾讯云 TAT）用 BSON 帧传文件内容，
// 这里只实现那条通道真正会用到的类型，保持零依赖。
//
// 编解码逻辑改写自 magpie-lightvela-plus（MIT, Copyright (c) 2026 ikashana），
// 见仓库根目录 LICENSE。

class Writer {
  constructor() {
    this.bytes = []
  }
  u8(v) {
    this.bytes.push(v & 0xff)
  }
  i32(v) {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setInt32(0, v, true)
    this.bytes.push(...b)
  }
  f64(v) {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat64(0, v, true)
    this.bytes.push(...b)
  }
  raw(arr) {
    for (const x of arr) this.bytes.push(x)
  }
  cstr(s) {
    this.raw(new TextEncoder().encode(s))
    this.u8(0)
  }
  str(s) {
    const e = new TextEncoder().encode(s)
    this.i32(e.length + 1)
    this.raw(e)
    this.u8(0)
  }
}

function element(w, name, value) {
  if (typeof value === "string") {
    w.u8(0x02)
    w.cstr(name)
    w.str(value)
  } else if (typeof value === "boolean") {
    w.u8(0x08)
    w.cstr(name)
    w.u8(value ? 1 : 0)
  } else if (typeof value === "number") {
    if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) {
      w.u8(0x10)
      w.cstr(name)
      w.i32(value)
    } else {
      w.u8(0x01)
      w.cstr(name)
      w.f64(value)
    }
  } else if (value === null || value === undefined) {
    w.u8(0x0a)
    w.cstr(name)
  } else if (value instanceof Uint8Array) {
    w.u8(0x05)
    w.cstr(name)
    w.i32(value.length)
    w.u8(0)
    w.raw(value)
  } else if (Array.isArray(value)) {
    w.u8(0x04)
    w.cstr(name)
    const sub = {}
    value.forEach((v, i) => (sub[String(i)] = v))
    w.raw(bsonEncode(sub))
  } else if (typeof value === "object") {
    w.u8(0x03)
    w.cstr(name)
    w.raw(bsonEncode(value))
  } else {
    throw new Error("bson: unsupported value type")
  }
}

export function bsonEncode(doc) {
  const body = new Writer()
  for (const [k, v] of Object.entries(doc)) element(body, k, v)
  const head = new Writer()
  head.i32(body.bytes.length + 5)
  const out = new Uint8Array(4 + body.bytes.length + 1)
  out.set(head.bytes, 0)
  out.set(body.bytes, 4)
  out[out.length - 1] = 0
  return out
}

export function bsonDecode(input, offset = 0) {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input)
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  const dec = new TextDecoder("utf-8", { fatal: true })
  const invalid = () => {
    throw new Error("bson: invalid or truncated document")
  }
  const decode = (start, limit, depth) => {
    if (!Number.isSafeInteger(start) || start < 0 || start + 4 > limit || depth > 64) invalid()
    const total = dv.getInt32(start, true)
    if (total < 5 || start + total > limit) invalid()
    const end = start + total - 1
    if (u8[end] !== 0) invalid()
    let p = start + 4
    const out = {}
    const seen = new Set()
    const need = (n, bound = end) => {
      if (!Number.isSafeInteger(n) || n < 0 || p + n > bound) invalid()
    }
    const readI32 = (bound = end) => {
      need(4, bound)
      const value = dv.getInt32(p, true)
      p += 4
      return value
    }
    const readCStr = () => {
      const from = p
      while (p < end && u8[p] !== 0) p++
      if (p >= end) invalid()
      const value = dec.decode(u8.subarray(from, p))
      p++
      return value
    }
    const readStr = (bound = end) => {
      const n = readI32(bound)
      if (n < 1) invalid()
      need(n, bound)
      if (u8[p + n - 1] !== 0) invalid()
      const value = dec.decode(u8.subarray(p, p + n - 1))
      p += n
      return value
    }
    while (p < end) {
      const type = u8[p++]
      if (type === 0) invalid()
      const name = readCStr()
      if (seen.has(name)) invalid()
      seen.add(name)
      let value
      switch (type) {
        case 0x01:
          need(8)
          value = dv.getFloat64(p, true)
          p += 8
          break
        case 0x02:
        case 0x0d:
          value = readStr()
          break
        case 0x03: {
          const sub = decode(p, end, depth + 1)
          value = sub.value
          p += sub.length
          break
        }
        case 0x04: {
          const sub = decode(p, end, depth + 1)
          const keys = Object.keys(sub.value)
          if (keys.some((key, i) => key !== String(i))) invalid()
          value = keys.map((key) => sub.value[key])
          p += sub.length
          break
        }
        case 0x05: {
          const n = readI32()
          need(1)
          const subtype = u8[p++]
          need(n)
          if (subtype === 2) {
            if (n < 4) invalid()
            const inner = readI32()
            if (inner !== n - 4) invalid()
            need(inner)
            value = u8.slice(p, p + inner)
            p += inner
          } else {
            value = u8.slice(p, p + n)
            p += n
          }
          break
        }
        case 0x07:
          need(12)
          value = [...u8.subarray(p, p + 12)].map((x) => x.toString(16).padStart(2, "0")).join("")
          p += 12
          break
        case 0x08:
          need(1)
          if (u8[p] !== 0 && u8[p] !== 1) invalid()
          value = u8[p++] !== 0
          break
        case 0x09:
        case 0x11:
        case 0x12:
          need(8)
          value = Number(dv.getBigInt64(p, true))
          p += 8
          break
        case 0x0a:
          value = null
          break
        case 0x0b:
          readCStr()
          readCStr()
          value = null
          break
        case 0x0f: {
          need(4)
          const n = dv.getInt32(p, true)
          if (n < 14) invalid()
          need(n)
          const scopeEnd = p + n
          p += 4
          readStr(scopeEnd)
          const sub = decode(p, scopeEnd, depth + 1)
          p += sub.length
          if (p !== scopeEnd) invalid()
          value = null
          break
        }
        case 0x10:
          value = readI32()
          break
        case 0x13:
          need(16)
          value = dv.getFloat64(p, true)
          p += 16
          break
        case 0x7f:
        case 0xff:
          continue
        default:
          throw new Error("bson: unknown element type")
      }
      Object.defineProperty(out, name, { value, enumerable: true, configurable: true, writable: true })
    }
    if (p !== end) invalid()
    return { value: out, length: total }
  }
  return decode(offset, u8.length, 0)
}
