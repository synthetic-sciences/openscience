import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { ProviderProfile } from "@synsci/sdk/v2/client"
import "./profile-limits.css"

type Usage = ProviderProfile["usage"]

function duration(minutes: number) {
  if (minutes % 1440 === 0) return minutes / 1440 + "d"
  if (minutes % 60 === 0) return minutes / 60 + "h"
  return minutes + "m"
}

function timestamp(time: number, seconds = false) {
  return new Date(time).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(seconds ? ({ second: "2-digit" } as const) : {}),
  })
}

function percent(value: number) {
  if (value > 0 && value < 1) return "<1%"
  return Math.floor(value) + "%"
}

export function profileLimits(usage: Usage, now: number) {
  if (
    !Array.isArray(usage?.windows) ||
    !Number.isSafeInteger(usage.observedAt) ||
    usage.observedAt <= 0 ||
    usage.observedAt > 8_640_000_000_000_000
  )
    return []
  return usage.windows.slice(0, 2).flatMap((window) => {
    if (!Number.isFinite(window?.resetAt) || window.resetAt <= now || window.resetAt > 8_640_000_000_000_000) return []
    const subscription = window.kind === "subscription"
    if (
      subscription &&
      (!Number.isFinite(window.usedPercent) || !Number.isSafeInteger(window.windowMinutes) || window.windowMinutes <= 0)
    )
      return []
    if (
      !subscription &&
      ((window.kind !== "tokens" && window.kind !== "requests") ||
        !Number.isSafeInteger(window.limit) ||
        !Number.isSafeInteger(window.remaining) ||
        window.limit <= 0)
    )
      return []
    const left = subscription ? 100 - window.usedPercent : (window.remaining / window.limit) * 100
    if (!Number.isFinite(left) || left < 0 || left > 100) return []
    const title = subscription
      ? duration(window.windowMinutes) + " limit"
      : window.kind === "requests"
        ? "Requests"
        : "Tokens"
    const amount = subscription
      ? percent(left) + " left"
      : (window.kind === "tokens" ? "≈" : "") +
        window.remaining.toLocaleString() +
        " of " +
        window.limit.toLocaleString() +
        " left"
    const timing = (subscription ? "Resets " : "Refills ") + timestamp(window.resetAt, !subscription)
    return [{ title, amount, timing, left, resetAt: window.resetAt, summary: title + " · " + amount + " · " + timing }]
  })
}

// Only expire existing readings. Opening an account menu must never make a
// provider request or keep polling for fresh limits.
export function ProfileLimits(props: { usage: Usage; mode: "settings" | "menu" | "current" }) {
  const [now, setNow] = createSignal(Date.now())
  const entries = createMemo(() => profileLimits(props.usage, now()))
  const tightest = createMemo(() => [...entries()].sort((a, b) => a.left - b.left)[0])
  const observed = () => props.usage && "As of " + timestamp(props.usage.observedAt)
  const details = () => [...entries().map((entry) => entry.summary), observed()].join("\n")
  createEffect(() => {
    if (!entries().length) return
    const expires = Math.min(...entries().map((entry) => entry.resetAt))
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, Math.min(2_147_000_000, expires - Date.now() + 1)))
    onCleanup(() => clearTimeout(timer))
  })
  return (
    <Show when={tightest()}>
      {(low) => (
        <Show
          when={props.mode === "settings"}
          fallback={
            <span class="profile-remaining" data-low={low().left <= 10} title={details()} aria-label={details()}>
              <Show when={props.mode === "menu"}>
                <span>{low().title.replace(" limit", "")}</span>
              </Show>
              {percent(low().left)} left
            </span>
          }
        >
          <div class="profile-limits" aria-label="Last reported limits" role="group">
            <div class="profile-windows">
              <For each={entries()}>
                {(entry) => (
                  <div class="profile-limit" data-low={entry.left <= 10}>
                    <span class="profile-limit__window">{entry.title}</span>
                    <span class="profile-limit__track" aria-hidden="true">
                      <span style={{ width: entry.left + "%" }} />
                    </span>
                    <span class="profile-limit__amount">{entry.amount}</span>
                    <span class="profile-limit__time">{entry.timing}</span>
                  </div>
                )}
              </For>
            </div>
            <span class="profile-limit__observed">{observed()}</span>
          </div>
        </Show>
      )}
    </Show>
  )
}
