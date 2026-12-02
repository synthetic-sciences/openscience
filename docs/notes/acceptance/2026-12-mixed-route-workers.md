# Acceptance: mixed-route workers (Deep and Fast lists)

Live check for roadmap #11 and the delegated-route row of issue #1112.

- Date: 2026-12-02
- Client: dev build of `feat/mixed-route-workers` at `2f4e0eb5` (package version 2.0.154), Linux
- Server: `openscience serve` from the branch, a separate config folder, the person's own accounts
- Main agent: GPT-6.2 Sol through ChatGPT sign-in

## Lists used

| Role | Order | Entry                                                  |
| ---- | ----- | ------------------------------------------------------ |
| Deep | 1     | GPT-6.2 Sol · Subscription (`openai-codex`, `chatgpt`) |
| Deep | 2     | Claude Sonnet 5.5 · Your key (`openrouter`, `byok`)    |
| Fast | 1     | GLM-5.3 · Your key (`openrouter`, `byok`)              |
| Fast | 2     | Kimi K2.6 · Your key (`openrouter`, `byok`)            |

Bounded runs on: $2 and 600,000 tokens per conversation, Wallet cap $1.

## Results

**1. Each role runs on its first available entry.** One task asked the main agent for a Deep code fix and a
Fast reading job in parallel.

| Worker | Recorded route                      | Outcome                         | Accounting line                        |
| ------ | ----------------------------------- | ------------------------------- | -------------------------------------- |
| Deep   | `openai-codex/gpt-6.2-sol`, chatgpt | fixed `median`, its test passed | 68,734 tokens of a 150,000-token grant |
| Fast   | `openrouter/z-ai/glm-5.3`, byok     | read the notes correctly        | $0.0112 of a $0.50 grant               |

`worker_status` showed the ChatGPT usage line ("0% of weekly limit, resets Dec 9 11:54"), each own-key entry's
price, both pools and "cooling down: none". Pass.

**2. A subscription limit moves the next Deep worker to the next entry.** A cooldown was set for the ChatGPT
account ("ChatGPT weekly limit (simulated)", two hours), then one Deep worker was started.

- The task result listed `skipped: GPT-6.2 Sol · Subscription (limit until 19:46)`.
- The worker ran on `openrouter/anthropic/claude-sonnet-5.5`, byok, recorded with reason "earlier entries
  skipped", and completed for $0.0654.
- The main agent kept running on GPT-6.2 Sol: cooldowns apply to workers only.
- `worker_status` named Claude Sonnet 5.5 as next, showed the cooldown, and showed the default grant ($0.48) and
  the floor ($0.27 for a 5K brief).

Pass. The cooldown was cleared afterwards.

**3. Wallet workers (added the same day, client at `6de7d1d7`, dashboard backend `app.syntheticsciences.ai`).**
The server ran without a personal OpenRouter key and with `billing.llm: "managed"`, so OpenRouter entries used the
Wallet.

- A Fast worker on Claude Haiku 4.5 · Wallet completed for $0.0107. The card showed the amber "Wallet · costs you"
  chip, the "Worker on Wallet" notice appeared, and `worker_status` showed the Wallet cap going down from $1.00 and the
  Wallet balance.
- With the Wallet cap set to $0.005, the next Wallet worker was refused before any call ($0 charged). In the app the
  person was asked "Raise the Wallet cap by $1.00?"; after Raise, the main agent continued the same `task_id` and the
  worker completed. Headless and autonomous runs finish from the saved result instead.
- Found and fixed during the check: the limit message counted only the dollar pool, so it said "no approval is
  needed" while the Wallet cap was the real limit (`6de7d1d7`).
- GLM 5.3 · Wallet returns `401 User not found.` from the gateway's upstream, on this branch, on `main` (`894c3015`)
  and on the released 2.0.154 alike. It is a server-side route problem, not a client defect.

## Not covered live

- **Resume after a real usage limit.** Forcing a real 429 from a subscription mid-worker was not attempted. The
  stop, the resume onto the next entry in the same session with earlier tool results intact, and compaction on a
  smaller window are covered by `worker-limit` and `task-roles` against a local provider.

## Found during the check

- The OpenRouter key stored in `auth.json` on this machine was rejected with 401; the check used another personal
  key passed through the config's `{env:OPENROUTER_API_KEY}`. Not a defect in the branch.
