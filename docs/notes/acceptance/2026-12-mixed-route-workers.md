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

## Not covered live

- **Wallet entries.** The only OpenRouter credential on this machine is a personal key, so no model resolved to
  the Wallet route. Wallet selection, the per-conversation cap, raising it through approval and the Wallet notice
  are covered by the automated tests (`worker-grant`, `task-roles`, `subagent-budget` server route, worker card).
- **Resume after a real usage limit.** Forcing a real 429 from a subscription mid-worker was not attempted. The
  stop, the resume onto the next entry in the same session with earlier tool results intact, and compaction on a
  smaller window are covered by `worker-limit` and `task-roles` against a local provider.

## Found during the check

- The OpenRouter key stored in `auth.json` on this machine was rejected with 401; the check used another personal
  key passed through the config's `{env:OPENROUTER_API_KEY}`. Not a defect in the branch.
