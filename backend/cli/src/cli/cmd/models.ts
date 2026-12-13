import type { Argv } from "yargs"
import { Auth } from "../../auth"
import { Instance } from "../../project/instance"
import { Provider } from "../../provider/provider"
import { ModelsDev } from "../../provider/models"
import { CodexModels } from "../../provider/codex-models"
import { ManagedPricing } from "../../provider/managed-pricing"
import { Flag } from "../../flag/flag"
import { cmd } from "./cmd"
import { UI } from "../ui"
import { EOL } from "os"

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI (Codex subscription)",
  google: "Google",
  gemini: "Google Gemini",
  xai: "xAI",
  "xai-subscription": "Grok",
  meta: "Meta Model API",
  openrouter: "OpenRouter",
  togetherai: "Together AI",
  together: "Together AI",
  groq: "Groq",
  "fireworks-ai": "Fireworks AI",
  fireworks: "Fireworks AI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  cerebras: "Cerebras",
  perplexity: "Perplexity",
}

/** Classify the user-owned route behind a provider.
 *
 *  Detection rules:
 *  - openai-codex routes via OAuth (Sign in with ChatGPT), neither.
 *  - a managed provider using an Atlas key and proxy is the selected Ace workspace.
 *  - Atlas keys and proxy URLs outside that managed route are rejected by the provider layer.
 *  - anything else with a key → BYOK.
 */
function routingLabel(providerID: string, provider: Provider.Info): string {
  if (providerID === "xai-subscription") return "Grok subscription"
  if (providerID === "openai-codex") return "ChatGPT subscription"
  // Read the EFFECTIVE credential, not just provider.key: a custom loader stores
  // its key under options.apiKey (e.g. openrouter), and a multi-env provider
  // (google's GEMINI_API_KEY + GOOGLE_GENERATIVE_AI_API_KEY) leaves provider.key
  // unset — its key lives only in the env. Keying off provider.key alone
  // mislabels both as "unconfigured" while their models list fine. The "public"
  // demo sentinel is not a real credential.
  const effective = Provider.effectiveKey(provider)
  const baseURL = (provider.options?.baseURL as string | undefined) ?? ""
  if (provider.source === "managed" && Auth.isAtlasApiKey(effective) && baseURL.includes("/api/llm/proxy/")) {
    return "Ace workspace"
  }
  if (Auth.isAtlasApiKey(effective) || baseURL.includes("/api/llm/proxy/")) return "retired credential"
  // A config-registered local endpoint stores its key under options.apiKey (not
  // provider.key), so it would otherwise read as "unconfigured".
  if (Provider.isLocalBaseURL(baseURL)) return "local"
  if (effective && effective !== "public") return "your key"
  return "unconfigured"
}

function prettyProviderName(providerID: string): string {
  return PROVIDER_LABELS[providerID] ?? providerID
}

export const ModelsCommand = cmd({
  command: "model [provider]",
  aliases: ["models"],
  describe: "list all available models",
  builder: (yargs: Argv) => {
    return yargs
      .positional("provider", {
        describe: "provider ID to filter models by",
        type: "string",
        array: false,
      })
      .option("verbose", {
        describe: "use more verbose model output (includes metadata like costs)",
        type: "boolean",
      })
      .option("refresh", {
        describe: "refresh the models cache from models.dev",
        type: "boolean",
      })
      .option("flat", {
        describe: "print one provider/model id per line (legacy format)",
        type: "boolean",
      })
  },
  handler: async (args) => {
    if (args.refresh) {
      await ModelsDev.refresh()
      UI.println(UI.Style.TEXT_SUCCESS_BOLD + "Models cache refreshed" + UI.Style.TEXT_NORMAL)
    }

    await Instance.provide({
      directory: process.cwd(),
      async fn() {
        // Wait for the lists that come from a server, so a one-off listing is not the offline fallback: ChatGPT
        // sign-in's from Codex (when there is no fresh copy) and the Wallet's from Ace (within the account
        // deadline; signed out it returns at once).
        if (!Flag.OPENSCIENCE_DISABLE_MODELS_FETCH)
          await Promise.all([
            Auth.get("openai-codex").then((auth) => (auth ? CodexModels.ensure() : undefined)),
            ManagedPricing.catalog({ force: true }),
          ])
        const providers = await Provider.list()

        function printFlat(providerID: string, verbose?: boolean) {
          const provider = providers[providerID]
          const sortedModels = Object.entries(provider.models).sort(([a], [b]) => a.localeCompare(b))
          for (const [modelID, model] of sortedModels) {
            process.stdout.write(`${providerID}/${modelID}`)
            process.stdout.write(EOL)
            if (verbose) {
              process.stdout.write(JSON.stringify(model, null, 2))
              process.stdout.write(EOL)
            }
          }
        }

        function printGrouped(providerID: string, verbose?: boolean) {
          const provider = providers[providerID]
          const sortedModels = Object.entries(provider.models).sort(([a], [b]) => a.localeCompare(b))
          if (sortedModels.length === 0) return
          const label = routingLabel(providerID, provider)
          const name = prettyProviderName(providerID)
          process.stdout.write(`${UI.Style.TEXT_HIGHLIGHT_BOLD}${name}${UI.Style.TEXT_NORMAL} (${label})` + EOL)
          for (const [modelID, model] of sortedModels) {
            process.stdout.write(`    ${modelID}` + EOL)
            if (verbose) {
              process.stdout.write(JSON.stringify(model, null, 2) + EOL)
            }
          }
          process.stdout.write(EOL)
        }

        if (args.provider) {
          const provider = providers[args.provider]
          if (!provider) {
            UI.error(`Provider not found: ${args.provider}`)
            return
          }
          if (args.flat) {
            printFlat(args.provider, args.verbose)
          } else {
            printGrouped(args.provider, args.verbose)
          }
          return
        }

        const providerIDs = Object.keys(providers).sort((a, b) => a.localeCompare(b))

        const printer = args.flat ? printFlat : printGrouped
        for (const providerID of providerIDs) {
          printer(providerID, args.verbose)
        }
      },
    })
  },
})
