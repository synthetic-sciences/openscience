// Reads and patches the WebM files Chromium's MediaRecorder writes (EBML):
// the Duration it leaves out, and the timestamp of the last frame. Pure: no
// "electron" import, tested from bun.

const SEGMENT = 0x18538067
const INFO = 0x1549a966
const CLUSTER = 0x1f43b675
const TIMECODE_SCALE = 0x2ad7b1
const DURATION = 0x4489
const TIMECODE = 0xe7
const SIMPLE_BLOCK = 0xa3
const BLOCK_GROUP = 0xa0
const BLOCK = 0xa1
// Elements that end a cluster of unknown size.
const TOP_LEVEL = new Set([CLUSTER, 0x1c53bb6b, 0x1254c367, INFO, 0x1654ae6b, 0x114d9b74, 0x1043a770, 0x1941a469])

const vintLength = (byte) => {
  for (let i = 0; i < 8; i++) if (byte & (0x80 >> i)) return i + 1
  return 0
}

function readId(buf, pos) {
  const length = vintLength(buf[pos])
  if (!length || length > 4 || pos + length > buf.length) throw new Error("bad element id")
  let id = 0
  for (let i = 0; i < length; i++) id = id * 256 + buf[pos + i]
  return { id, length }
}

function readSize(buf, pos) {
  const length = vintLength(buf[pos])
  if (!length || pos + length > buf.length) throw new Error("bad element size")
  let value = buf[pos] & (0xff >> length)
  let unknown = value === 0xff >> length
  for (let i = 1; i < length; i++) {
    value = value * 256 + buf[pos + i]
    if (buf[pos + i] !== 0xff) unknown = false
  }
  return { value, length, unknown }
}

function sizeBytes(value, length) {
  if (value >= 2 ** (7 * length) - 1) throw new Error("size does not fit")
  const out = Buffer.alloc(length)
  let v = value
  for (let i = length - 1; i >= 0; i--) {
    out[i] = v % 256
    v = Math.floor(v / 256)
  }
  out[0] |= 0x80 >> (length - 1)
  return out
}

/** Each element of [start, end): id, header length, data start and size (undefined when unknown). */
function* elements(buf, start, end) {
  let pos = start
  while (pos < end) {
    const id = readId(buf, pos)
    const size = readSize(buf, pos + id.length)
    const data = pos + id.length + size.length
    yield { id: id.id, pos, data, size: size.unknown ? undefined : size.value, sizeLength: size.length }
    if (size.unknown) return
    pos = data + size.value
  }
}

function uint(buf, start, length) {
  let value = 0
  for (let i = 0; i < length; i++) value = value * 256 + buf[start + i]
  return value
}

function segmentOf(buf) {
  for (const element of elements(buf, 0, buf.length)) {
    if (element.id === SEGMENT) return element
  }
}

function infoOf(buf) {
  const segment = segmentOf(buf)
  if (!segment) return {}
  const end = segment.size === undefined ? buf.length : segment.data + segment.size
  for (const element of elements(buf, segment.data, end)) {
    if (element.id === CLUSTER) break
    if (element.id !== INFO || element.size === undefined) continue
    let scale = 1_000_000
    let duration
    for (const child of elements(buf, element.data, element.data + element.size)) {
      if (child.id === TIMECODE_SCALE) scale = uint(buf, child.data, child.size ?? 0)
      if (child.id === DURATION) duration = child
    }
    return { segment, info: element, scale, duration }
  }
  return { segment }
}

const readFloat = (buf, at, size) => (size === 4 ? buf.readFloatBE(at) : buf.readDoubleBE(at))

/** The Duration a WebM declares, in milliseconds, if any. */
export function webmDuration(buf) {
  try {
    const { info, scale, duration } = infoOf(buf)
    if (!info || !duration) return undefined
    return (readFloat(buf, duration.data, duration.size) * scale) / 1e6
  } catch {
    return undefined
  }
}

/**
 * Chromium's MediaRecorder writes no Duration, so players show none: this adds
 * it to the Info element (or replaces it). Clusters are untouched. Anything that
 * is not a WebM it can read is returned as it was.
 * @param {Buffer} buf @param {number} ms
 */
export function withWebmDuration(buf, ms) {
  try {
    const { segment, info, scale, duration } = infoOf(buf)
    if (!segment || !info) return buf
    const value = (ms * 1e6) / scale
    if (duration && (duration.size === 8 || duration.size === 4)) {
      const out = Buffer.from(buf)
      if (duration.size === 8) out.writeDoubleBE(value, duration.data)
      else out.writeFloatBE(value, duration.data)
      return out
    }
    const element = Buffer.alloc(11)
    element.writeUInt16BE(DURATION, 0)
    element[2] = 0x88
    element.writeDoubleBE(value, 3)
    const infoEnd = info.data + info.size
    const infoHeader = Buffer.concat([
      buf.subarray(info.pos, info.data - info.sizeLength),
      sizeBytes(info.size + 11, info.sizeLength),
    ])
    let head = buf.subarray(0, info.pos)
    if (segment.size !== undefined) {
      head = Buffer.concat([
        buf.subarray(0, segment.data - segment.sizeLength),
        sizeBytes(segment.size + 11, segment.sizeLength),
        buf.subarray(segment.data, info.pos),
      ])
    }
    return Buffer.concat([head, infoHeader, buf.subarray(info.data, infoEnd), element, buf.subarray(infoEnd)])
  } catch {
    return buf
  }
}

/** The timestamp of the last frame of a WebM, in milliseconds: how long it really plays. */
export function webmLastTimestamp(buf) {
  const segment = segmentOf(buf)
  if (!segment) return undefined
  const { scale = 1_000_000 } = infoOf(buf)
  let last
  let pos = segment.data
  const end = segment.size === undefined ? buf.length : segment.data + segment.size
  const block = (at) => {
    const track = readSize(buf, at)
    return buf.readInt16BE(at + track.length)
  }
  while (pos < end) {
    const id = readId(buf, pos)
    const size = readSize(buf, pos + id.length)
    const data = pos + id.length + size.length
    if (id.id !== CLUSTER) {
      if (size.unknown) break
      pos = data + size.value
      continue
    }
    const clusterEnd = size.unknown ? end : data + size.value
    let cluster = 0
    let at = data
    while (at < clusterEnd) {
      const child = readId(buf, at)
      if (TOP_LEVEL.has(child.id)) break
      const childSize = readSize(buf, at + child.length)
      const childData = at + child.length + childSize.length
      if (child.id === TIMECODE) cluster = uint(buf, childData, childSize.value)
      if (child.id === SIMPLE_BLOCK) last = Math.max(last ?? 0, cluster + block(childData))
      if (child.id === BLOCK_GROUP) {
        for (const inner of elements(buf, childData, childData + childSize.value))
          if (inner.id === BLOCK) last = Math.max(last ?? 0, cluster + block(inner.data))
      }
      at = childData + childSize.value
    }
    pos = at
  }
  return last === undefined ? undefined : (last * scale) / 1e6
}
