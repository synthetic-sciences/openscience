import { $ } from "@/process/host-shell"
import path from "path"

export namespace Archive {
  export async function extractZip(zipPath: string, destDir: string) {
    if (process.platform === "win32") {
      // Paths travel as data, including any apostrophes or wildcard characters.
      const command =
        "$ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath $env:OPENSCIENCE_ZIP_INPUT -DestinationPath $env:OPENSCIENCE_ZIP_OUTPUT -Force"
      await $`powershell -NoProfile -NonInteractive -Command ${command}`
        .env({
          ...process.env,
          OPENSCIENCE_ZIP_INPUT: path.resolve(zipPath),
          OPENSCIENCE_ZIP_OUTPUT: path.resolve(destDir),
        })
        .quiet()
    } else {
      await $`unzip -o -q ${zipPath} -d ${destDir}`.quiet()
    }
  }
}
