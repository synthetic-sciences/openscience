import { FaqSection } from "@/components/Faq"
import { Footer } from "@/components/Footer"
import Header from "@/components/Header"
import { useMeta } from "@/components/Meta"
import { ProviderMark, ProviderRow, PROVIDER_NAMES } from "@/components/ProviderMark"
import { WalletFigure } from "@/components/WalletFigure"
import { DASHBOARD, docs } from "@/data/links"

import { MANAGED_MODEL_DETAILS, MANAGED_OPENROUTER_MODELS } from "../../../../backend/cli/src/provider/managed-catalog"

const BRANDS: Record<string, string> = { google: "gemini", "x-ai": "xai", "z-ai": "zai" }
const MODELS = MANAGED_OPENROUTER_MODELS.map((id) => {
  const vendor = id.split("/")[0]
  const model = MANAGED_MODEL_DETAILS[id]
  return { ...model, provider: BRANDS[vendor] ?? vendor }
})

const HAS_MARK = new Set([
  "openai",
  "anthropic",
  "gemini",
  "xai",
  "zai",
  "deepseek",
  "moonshotai",
  "minimax",
  "meta",
  "nvidia",
])

/* Rows grouped by provider, in roster order, so the table reads like a
   booktabs table with one provider cell spanning its models. */
const GROUPS = MODELS.reduce<{ provider: string; models: (typeof MODELS)[number][] }[]>((groups, model) => {
  const last = groups[groups.length - 1]
  if (last && last.provider === model.provider) last.models.push(model)
  else groups.push({ provider: model.provider, models: [model] })
  return groups
}, [])

function tokens(value: number) {
  if (value >= 1_000_000)
    return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 2).replace(/\.?0+$/, "")}M`
  return `${Math.round(value / 1000)}K`
}

function Arrow() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M6.5 12L17 12M13 16.5L17.5 12L13 7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" />
    </svg>
  )
}

const INCLUDED: readonly (readonly [string, string, boolean?])[] = [
  ["Managed models", `${MODELS.length} reviewed models from OpenAI, Anthropic, Google, xAI, and more`],
  ["Managed search", "Research search for the agent with no search key to manage"],
  ["Memory", "Persistent memory across your sessions and projects", true],
  ["Ace-first plugins", "Exclusive integrations that land on Ace first", true],
]

const FAQ = [
  {
    q: "What is Ace?",
    a: (
      <p>
        Ace is the managed service inside OpenScience: reviewed models and research search behind one Wallet, with
        memory coming soon. Sign in to Synthetic Sciences and add a balance. The model selector shows the routes
        available to your workspace.
      </p>
    ),
  },
  {
    q: "What does Ace include?",
    a: (
      <p>
        Managed models on validated routes and managed research search with no search key to manage. Memory that
        persists across sessions and Ace-first plugins are coming soon. Everything else in OpenScience stays free and
        works without Ace.
      </p>
    ),
  },
  {
    q: "What makes Ace more reliable?",
    a: (
      <p>
        The same model can behave differently depending on which route serves it: quantized deployments, truncated
        context windows, and broken tool calling are common. Ace tests each model-and-route pair on scientific agent
        workloads before it enters the roster, verifies the route against the published model card, and drops routes
        that regress.
      </p>
    ),
  },
  {
    q: "Is Ace cheaper?",
    a: (
      <p>
        Ace uses the serving route's Wallet rates. Direct routes add no funding or service fee. OpenRouter routes
        include its 5.5% funding fee once in the displayed rates. See <a href={docs("pricing")}>pricing</a>.
      </p>
    ),
  },
  {
    q: "How much does Ace cost?",
    a: (
      <p>
        Access is free to enable. Purchased funds or valid promotional credits cover pay-as-you-go usage, without
        requiring a saved card. Each request settles at its serving route's Wallet rate. A request may reserve funds
        while it runs; unused reservations are released, and a small request is never rounded up to a full cent. Card
        processing charges are disclosed at checkout and are separate from your Wallet value.
      </p>
    ),
  },
  {
    q: "What about data and privacy?",
    a: (
      <p>
        Ace requests pass through the Synthetic Sciences gateway to the provider. The gateway records the route, token
        counts, and cost so it can bill you. Session trace sharing is on by default while signed in and includes
        prompts, responses and tool activity. You can turn sharing off in General settings or your account; saved
        opt-outs are preserved. Read the <a href="/privacy">privacy page</a>.
      </p>
    ),
  },
  {
    q: "Can I set spend limits?",
    a: (
      <p>
        Yes. Set a managed-usage limit independently of payment setup. Auto reload requires separate consent and a saved
        card, with its own monthly charge limit. It adds a fixed $20 below $5, plus the disclosed processing fee.
      </p>
    ),
  },
  {
    q: "Which Wallet pays?",
    a: (
      <p>
        The funding workspace selected in Customize → General. Balances are not pooled across workspaces, and if that
        workspace cannot pay, OpenScience does not silently switch to another one. Every managed request carries its
        funding context and the client rejects a response whose scope does not match.
      </p>
    ),
  },
  {
    q: "Can I cancel?",
    a: <p>Yes. Turn off auto reload at any time and keep using your remaining balance, or disconnect Ace entirely.</p>,
  },
  {
    q: "Can I still use my own keys?",
    a: (
      <p>
        Always. Your own provider keys, ChatGPT Plus or Pro sign-in, and local models never touch the gateway and never
        debit your Wallet. Local keys take precedence over Ace when both are configured for a provider.
      </p>
    ),
  },
]

export default function Ace() {
  useMeta({
    title: "OpenScience | Ace",
    description:
      "Ace is a reviewed roster of AI models tested and benchmarked for scientific agents, with one Wallet and transparent per-request pricing.",
    path: "/ace",
  })

  return (
    <main id="top" data-page="ace">
      <div data-component="container">
        <Header current="ace" />

        <div data-component="content">
          <section data-component="hero">
            <div data-slot="hero-copy">
              <h1>Reliable, optimized models for scientific agents</h1>
              <p>
                Ace gives you access to a handpicked set of AI models, search and memory providers that OpenScience has
                tested and benchmarked for scientific agents. No need to worry about inconsistent performance and
                quality, use validated models that work.
              </p>
              <ProviderRow />
              <a href={DASHBOARD} data-slot="button" target="_blank" rel="noreferrer">
                <span>Get started with Ace</span>
                <Arrow />
              </a>
            </div>
            <div data-slot="pricing-copy">
              <p>
                <strong>Add a $20 pay-as-you-go balance</strong>{" "}
                <span>
                  (direct routes add no fee; OpenRouter funding fees are included in Wallet rates; card processing is
                  separate)
                </span>
              </p>
              <p>Models and search in one Wallet, memory coming soon. Set a monthly cap. Cancel any time.</p>
            </div>
          </section>

          <section data-component="section" id="included" data-nav="What it includes">
            <div data-slot="section-title">
              <h3>What Ace includes</h3>
              <p>One sign-in adds the managed services to OpenScience. Your own keys and local models keep working.</p>
            </div>
            <ul data-slot="list">
              {INCLUDED.map(([term, body, soon]) => (
                <li key={term}>
                  <span data-slot="marker">•</span>
                  <div>
                    <strong>{term}</strong>
                    {body}
                    {soon ? <em data-slot="soon">coming soon</em> : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section data-component="section" id="how" data-nav="How it works">
            <div data-slot="section-title">
              <h3>How Ace works</h3>
              <p>Ace is built into OpenScience. Use it alongside your own keys, subscriptions, and local models.</p>
            </div>
            <ol data-slot="list">
              <li>
                <span data-slot="marker">1.</span>
                <div>
                  <strong>Sign in and check your available credit</strong>Customize → Models → Ace, or follow the{" "}
                  <a href={docs("ace")}>setup instructions</a>
                </div>
              </li>
              <li>
                <span data-slot="marker">2.</span>
                <div>
                  <strong>Pay per request</strong>At the selected route's <a href={docs("pricing")}>Wallet rates</a>,
                  settled from verified usage. Direct routes add no fee; OpenRouter funding fees are included once
                </div>
              </li>
              <li>
                <span data-slot="marker">3.</span>
                <div>
                  <strong>Auto reload, if you want it</strong>With separate consent and a saved card, add $20 when
                  purchased funds fall below $5, plus the disclosed processing fee, up to your monthly charge limit
                </div>
              </li>
            </ol>
            <WalletFigure />
          </section>

          <section data-component="section" id="models" data-nav="Models">
            <div data-slot="section-title">
              <h3>Models</h3>
              <p>
                During a rollout, Ace switches each model family when the new version becomes available to your
                workspace. Check Customize → Models for your current versions, rates, and limits.
              </p>
            </div>
            <div data-component="catalog">
              <div data-component="table" data-variant="paper">
                <table>
                  <caption>
                    <strong>Table 1.</strong> Current generations in the Ace client roster.
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Provider</th>
                      <th scope="col">Model</th>
                      <th scope="col" data-align="right">
                        Context
                      </th>
                      <th scope="col" data-align="right">
                        Max output
                      </th>
                      <th scope="col">Ace inputs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {GROUPS.map((group) =>
                      group.models.map((model, index) => (
                        <tr key={model.name} {...(index === 0 ? { "data-group": "" } : {})}>
                          {index === 0 ? (
                            <th scope="rowgroup" rowSpan={group.models.length}>
                              <span data-slot="model-name">
                                {HAS_MARK.has(group.provider) ? <ProviderMark id={group.provider} /> : null}
                                {PROVIDER_NAMES[group.provider] ?? group.provider}
                              </span>
                            </th>
                          ) : null}
                          <td>{model.name}</td>
                          <td data-align="right">{tokens(model.context)}</td>
                          <td data-align="right">{tokens(model.output)}</td>
                          <td>
                            <span data-slot="muted">
                              {model.input.filter((type) => type === "text" || type === "image").join(", ")}
                            </span>
                          </td>
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <FaqSection items={FAQ} />
        </div>
      </div>

      <Footer />
    </main>
  )
}
