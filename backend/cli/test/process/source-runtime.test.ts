import { expect, test } from "bun:test"
import { isSourceRuntime } from "../../src/process/source-runtime"

test.each(["/usr/bin/bun", "/opt/bun-1.3.14", "/opt/bun-v1.4.4", "/opt/BUN.EXE", "/opt/bun-1.3.14.exe"])(
  "%s runs the source",
  (file) => expect(isSourceRuntime(file)).toBe(true),
)

test.each(["/usr/bin/openscience", "/opt/openscience.exe", "/opt/bundle", "/opt/bun-openscience"])(
  "%s is a compiled binary",
  (file) => expect(isSourceRuntime(file)).toBe(false),
)
