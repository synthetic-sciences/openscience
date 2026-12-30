import { defineConfig } from "vite"
import solidPlugin from "vite-plugin-solid"
import fs from "fs"
import { iconSprites } from "./script/icon-sprites"

export default defineConfig({
  plugins: [
    solidPlugin(),
    providerIconsPlugin(),
    iconSprites("src/assets/icons/file-types", "src/components/file-icons", (name) =>
      name
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(""),
    ),
    iconSprites("src/assets/icons/provider", "src/components/provider-icons", (name) => name),
  ],
  server: { port: 3001 },
  build: {
    target: "esnext",
  },
  worker: {
    format: "es",
  },
})

function providerIconsPlugin() {
  return {
    name: "provider-icons-plugin",
    configureServer() {
      fetchProviderIcons()
    },
    buildStart() {
      fetchProviderIcons()
    },
  }
}

async function fetchProviderIcons() {
  const url = process.env.OPENSCIENCE_MODELS_URL || "https://models.dev"
  const providers = await fetch(`${url}/api.json`)
    .then((res) => res.json())
    .then((json) => Object.keys(json))
  await Promise.all(
    // Keep the checked-in first-party company mark out of remote catalog refreshes.
    providers
      .filter((provider) => provider !== "synsci")
      .map((provider) =>
        fetch(`${url}/logos/${provider}.svg`)
          .then((res) => res.text())
          .then((svg) => fs.writeFileSync(`./src/assets/icons/provider/${provider}.svg`, svg)),
      ),
  )
}
