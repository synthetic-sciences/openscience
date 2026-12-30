import path from "node:path"

/** The program that starts commands in the Windows sandbox. It is Microsoft MXC
 * v1.3.0, built without telemetry by .github/workflows/mxc-build.yml. */
export const WXC_EXEC = {
  release: "https://github.com/synthetic-sciences/openscience/releases/download/wxc-exec-v1.3.0",
  files: {
    "wxc-exec.exe": "724dc225f16d78038538f50d1bd7447d528e2886fb612f610881468ea24a7625",
    "wxc-exec.LICENSE.md": "d9a1b1e30d633d5732ea18e3cba9538d293ebc53e1a9e4e96ab739e0c5c4f1cb",
  },
}

/** Put it, with its license, beside `openscience.exe`. */
export async function addWxcExec(folder: string, source = WXC_EXEC) {
  for (const [name, sha256] of Object.entries(source.files)) {
    const response = await fetch(`${source.release}/${name}`)
    if (!response.ok) throw new Error(`Could not download ${name}: ${response.status} ${response.statusText}`)
    const bytes = await response.arrayBuffer()
    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256)
      throw new Error(`${name} does not have the expected SHA-256`)
    await Bun.write(path.join(folder, name), bytes)
  }
}
