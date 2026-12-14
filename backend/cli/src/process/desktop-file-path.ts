import { dlopen, FFIType, ptr } from "bun:ffi"

// The desktop sends one already-open file as stdin. Resolve that handle, never
// a caller-supplied filename. The result is compared with the intended root in
// Electron before the first byte is read or written.
export function desktopFilePath() {
  if (process.platform === "darwin") {
    const buffer = Buffer.alloc(1024)
    const F_GETPATH = 50
    // Darwin's arm64 ABI puts the variadic argument on the stack, after
    // all eight integer registers. On x64 it is the third register.
    const result =
      process.arch === "arm64"
        ? dlopen("/usr/lib/libSystem.B.dylib", {
            fcntl: {
              args: [
                FFIType.i32,
                FFIType.i32,
                FFIType.i64,
                FFIType.i64,
                FFIType.i64,
                FFIType.i64,
                FFIType.i64,
                FFIType.i64,
                FFIType.ptr,
              ],
              returns: FFIType.i32,
            },
          }).symbols.fcntl(0, F_GETPATH, 0, 0, 0, 0, 0, 0, ptr(buffer))
        : dlopen("/usr/lib/libSystem.B.dylib", {
            fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
          }).symbols.fcntl(0, F_GETPATH, ptr(buffer))
    if (result !== 0) return
    const end = buffer.indexOf(0)
    if (end > 0) return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end))
    return
  }
  if (process.platform !== "win32") return
  const lib = dlopen("kernel32.dll", {
    GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
    GetFinalPathNameByHandleW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.u32 },
  })
  const handle = lib.symbols.GetStdHandle(-10)
  if (!handle) return
  const buffer = Buffer.alloc(32768 * 2)
  const size = lib.symbols.GetFinalPathNameByHandleW(handle, ptr(buffer), buffer.length / 2, 0)
  if (!size || size >= buffer.length / 2) return
  const result = buffer.toString("utf16le", 0, size * 2)
  if (/^\\\\\?\\[a-z]:\\/i.test(result)) return result.slice(4)
}
