type Unit = "usd" | "tokens"

/** Spent so far: closed stretches (retired) plus what live workers have spent. Unspent grants are not spend. */
export const usedAmount = (
  pool: { retired?: Record<Unit, number>; workers: Record<string, { unit: Unit; spent: number }> },
  unit: Unit,
) =>
  (pool.retired?.[unit] ?? 0) +
  Object.values(pool.workers).reduce((sum, worker) => sum + (worker.unit === unit ? worker.spent : 0), 0)
