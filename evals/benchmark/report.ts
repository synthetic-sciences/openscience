import { compare, summarize, type Campaign } from "./results"
const [file, other, mode, ...extra] = process.argv.slice(2)
if (!file || extra.length || (mode && mode !== "--compare-models"))
  throw new Error("Usage: bun run eval:benchmark:report <campaign.json> [paired-campaign.json [--compare-models]]")
const campaign: Campaign = await Bun.file(file).json()
const summary = other
  ? compare(campaign, await Bun.file(other).json(), mode ? "model" : "configuration")
  : summarize(campaign)
console.log(JSON.stringify(summary, null, 2))
