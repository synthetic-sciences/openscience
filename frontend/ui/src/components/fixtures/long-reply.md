# Performance review

This is a synthetic long reply used to measure streaming render cost. It mixes every construct a research answer usually has: headings, paragraphs with inline formatting, nested lists, math, tables, quotes and code in two languages.

## 1. Data loading

The **data loading** stage is where most of the hidden cost sits. In the runs we compared, the median step took `137 ms`, but the tail was much longer: the p99 reached _940 ms_ once the cache was cold. The [benchmark notes](https://example.org/notes/1) describe the setup, and the summary below keeps only what changed between runs.

- Keep the input pipeline **deterministic**: seed every shuffle and record the seed.
- Cache decoded samples, not raw files; decoding dominates on small images.
  - On NTFS the per-file open cost is roughly 3× higher than on ext4.
  - Batching small files into shards removes most of it.
- Measure with `time.perf_counter()` around the step, never wall-clock dates.

The loss behaves as expected: with learning rate $\eta = 3 \times 10^{-4}$ and batch size $B = 32$, the update is

$$
\theta_{t+1} = \theta_t - \eta \, \nabla_\theta \mathcal{L}(\theta_t)
$$

```python
def run_data_loading(config, seed=1):
    import random, time
    random.seed(seed)
    started = time.perf_counter()
    results = []
    for epoch in range(config.epochs):
        batch = [random.random() for _ in range(config.batch_size)]
        loss = sum(x * x for x in batch) / len(batch)
        results.append({"epoch": epoch, "loss": round(loss, 4)})
    elapsed = time.perf_counter() - started
    return {"stage": "data loading", "elapsed": elapsed, "results": results}
```

> **Note.** Numbers for stage 1 come from three runs on the same machine; treat differences under 5% as noise.

1. Reproduce the slow path with a fixed seed.
2. Add a timing span around each sub-step.
3. Remove the largest cost first, then measure again.

```ts
export function summarize1(rows: { ms: number }[]) {
  const sorted = [...rows].map((row) => row.ms).sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p90: at(0.9), p99: at(0.99) }
}
```

## 2. Model training

The **model training** stage is where most of the hidden cost sits. In the runs we compared, the median step took `154 ms`, but the tail was much longer: the p99 reached _980 ms_ once the cache was cold. The [benchmark notes](https://example.org/notes/2) describe the setup, and the summary below keeps only what changed between runs.

- Keep the input pipeline **deterministic**: seed every shuffle and record the seed.
- Cache decoded samples, not raw files; decoding dominates on small images.
  - On NTFS the per-file open cost is roughly 3× higher than on ext4.
  - Batching small files into shards removes most of it.
- Measure with `time.perf_counter()` around the step, never wall-clock dates.

The loss behaves as expected: with learning rate $\eta = 3 \times 10^{-4}$ and batch size $B = 64$, the update is

$$
\theta_{t+1} = \theta_t - \eta \, \nabla_\theta \mathcal{L}(\theta_t)
$$

```python
def run_model_training(config, seed=2):
    import random, time
    random.seed(seed)
    started = time.perf_counter()
    results = []
    for epoch in range(config.epochs):
        batch = [random.random() for _ in range(config.batch_size)]
        loss = sum(x * x for x in batch) / len(batch)
        results.append({"epoch": epoch, "loss": round(loss, 4)})
    elapsed = time.perf_counter() - started
    return {"stage": "model training", "elapsed": elapsed, "results": results}
```

| Run | Median (ms) | p99 (ms) | Notes      |
| --- | ----------: | -------: | ---------- |
| r21 |         107 |      831 | cold cache |
| r22 |         114 |      862 | warm       |
| r23 |         121 |      893 | cold cache |
| r24 |         128 |      924 | warm       |
| r25 |         135 |      955 | cold cache |
| r26 |         142 |      986 | warm       |

> **Note.** Numbers for stage 2 come from three runs on the same machine; treat differences under 5% as noise.

1. Reproduce the slow path with a fixed seed.
2. Add a timing span around each sub-step.
3. Remove the largest cost first, then measure again.

```ts
export function summarize2(rows: { ms: number }[]) {
  const sorted = [...rows].map((row) => row.ms).sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p90: at(0.9), p99: at(0.99) }
}
```

## 3. Evaluation

The **evaluation** stage is where most of the hidden cost sits. In the runs we compared, the median step took `171 ms`, but the tail was much longer: the p99 reached _1020 ms_ once the cache was cold. The [benchmark notes](https://example.org/notes/3) describe the setup, and the summary below keeps only what changed between runs.

- Keep the input pipeline **deterministic**: seed every shuffle and record the seed.
- Cache decoded samples, not raw files; decoding dominates on small images.
  - On NTFS the per-file open cost is roughly 3× higher than on ext4.
  - Batching small files into shards removes most of it.
- Measure with `time.perf_counter()` around the step, never wall-clock dates.

The loss behaves as expected: with learning rate $\eta = 3 \times 10^{-4}$ and batch size $B = 96$, the update is

$$
\theta_{t+1} = \theta_t - \eta \, \nabla_\theta \mathcal{L}(\theta_t)
$$

```python
def run_evaluation(config, seed=3):
    import random, time
    random.seed(seed)
    started = time.perf_counter()
    results = []
    for epoch in range(config.epochs):
        batch = [random.random() for _ in range(config.batch_size)]
        loss = sum(x * x for x in batch) / len(batch)
        results.append({"epoch": epoch, "loss": round(loss, 4)})
    elapsed = time.perf_counter() - started
    return {"stage": "evaluation", "elapsed": elapsed, "results": results}
```

> **Note.** Numbers for stage 3 come from three runs on the same machine; treat differences under 5% as noise.

1. Reproduce the slow path with a fixed seed.
2. Add a timing span around each sub-step.
3. Remove the largest cost first, then measure again.

```ts
export function summarize3(rows: { ms: number }[]) {
  const sorted = [...rows].map((row) => row.ms).sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p90: at(0.9), p99: at(0.99) }
}
```

## 4. Error analysis

The **error analysis** stage is where most of the hidden cost sits. In the runs we compared, the median step took `188 ms`, but the tail was much longer: the p99 reached _1060 ms_ once the cache was cold. The [benchmark notes](https://example.org/notes/4) describe the setup, and the summary below keeps only what changed between runs.

- Keep the input pipeline **deterministic**: seed every shuffle and record the seed.
- Cache decoded samples, not raw files; decoding dominates on small images.
  - On NTFS the per-file open cost is roughly 3× higher than on ext4.
  - Batching small files into shards removes most of it.
- Measure with `time.perf_counter()` around the step, never wall-clock dates.

The loss behaves as expected: with learning rate $\eta = 3 \times 10^{-4}$ and batch size $B = 128$, the update is

$$
\theta_{t+1} = \theta_t - \eta \, \nabla_\theta \mathcal{L}(\theta_t)
$$

```python
def run_error_analysis(config, seed=4):
    import random, time
    random.seed(seed)
    started = time.perf_counter()
    results = []
    for epoch in range(config.epochs):
        batch = [random.random() for _ in range(config.batch_size)]
        loss = sum(x * x for x in batch) / len(batch)
        results.append({"epoch": epoch, "loss": round(loss, 4)})
    elapsed = time.perf_counter() - started
    return {"stage": "error analysis", "elapsed": elapsed, "results": results}
```

| Run | Median (ms) | p99 (ms) | Notes      |
| --- | ----------: | -------: | ---------- |
| r41 |         107 |      831 | cold cache |
| r42 |         114 |      862 | warm       |
| r43 |         121 |      893 | cold cache |
| r44 |         128 |      924 | warm       |
| r45 |         135 |      955 | cold cache |
| r46 |         142 |      986 | warm       |

> **Note.** Numbers for stage 4 come from three runs on the same machine; treat differences under 5% as noise.

1. Reproduce the slow path with a fixed seed.
2. Add a timing span around each sub-step.
3. Remove the largest cost first, then measure again.

```ts
export function summarize4(rows: { ms: number }[]) {
  const sorted = [...rows].map((row) => row.ms).sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p90: at(0.9), p99: at(0.99) }
}
```

## 5. Deployment

The **deployment** stage is where most of the hidden cost sits. In the runs we compared, the median step took `205 ms`, but the tail was much longer: the p99 reached _1100 ms_ once the cache was cold. The [benchmark notes](https://example.org/notes/5) describe the setup, and the summary below keeps only what changed between runs.

- Keep the input pipeline **deterministic**: seed every shuffle and record the seed.
- Cache decoded samples, not raw files; decoding dominates on small images.
  - On NTFS the per-file open cost is roughly 3× higher than on ext4.
  - Batching small files into shards removes most of it.
- Measure with `time.perf_counter()` around the step, never wall-clock dates.

The loss behaves as expected: with learning rate $\eta = 3 \times 10^{-4}$ and batch size $B = 160$, the update is

$$
\theta_{t+1} = \theta_t - \eta \, \nabla_\theta \mathcal{L}(\theta_t)
$$

```python
def run_deployment(config, seed=5):
    import random, time
    random.seed(seed)
    started = time.perf_counter()
    results = []
    for epoch in range(config.epochs):
        batch = [random.random() for _ in range(config.batch_size)]
        loss = sum(x * x for x in batch) / len(batch)
        results.append({"epoch": epoch, "loss": round(loss, 4)})
    elapsed = time.perf_counter() - started
    return {"stage": "deployment", "elapsed": elapsed, "results": results}
```

> **Note.** Numbers for stage 5 come from three runs on the same machine; treat differences under 5% as noise.

1. Reproduce the slow path with a fixed seed.
2. Add a timing span around each sub-step.
3. Remove the largest cost first, then measure again.

```ts
export function summarize5(rows: { ms: number }[]) {
  const sorted = [...rows].map((row) => row.ms).sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p90: at(0.9), p99: at(0.99) }
}
```

## 6. Monitoring

The **monitoring** stage is where most of the hidden cost sits. In the runs we compared, the median step took `222 ms`, but the tail was much longer: the p99 reached _1140 ms_ once the cache was cold. The [benchmark notes](https://example.org/notes/6) describe the setup, and the summary below keeps only what changed between runs.

- Keep the input pipeline **deterministic**: seed every shuffle and record the seed.
- Cache decoded samples, not raw files; decoding dominates on small images.
  - On NTFS the per-file open cost is roughly 3× higher than on ext4.
  - Batching small files into shards removes most of it.
- Measure with `time.perf_counter()` around the step, never wall-clock dates.

The loss behaves as expected: with learning rate $\eta = 3 \times 10^{-4}$ and batch size $B = 192$, the update is

$$
\theta_{t+1} = \theta_t - \eta \, \nabla_\theta \mathcal{L}(\theta_t)
$$

```python
def run_monitoring(config, seed=6):
    import random, time
    random.seed(seed)
    started = time.perf_counter()
    results = []
    for epoch in range(config.epochs):
        batch = [random.random() for _ in range(config.batch_size)]
        loss = sum(x * x for x in batch) / len(batch)
        results.append({"epoch": epoch, "loss": round(loss, 4)})
    elapsed = time.perf_counter() - started
    return {"stage": "monitoring", "elapsed": elapsed, "results": results}
```

| Run | Median (ms) | p99 (ms) | Notes      |
| --- | ----------: | -------: | ---------- |
| r61 |         107 |      831 | cold cache |
| r62 |         114 |      862 | warm       |
| r63 |         121 |      893 | cold cache |
| r64 |         128 |      924 | warm       |
| r65 |         135 |      955 | cold cache |
| r66 |         142 |      986 | warm       |

> **Note.** Numbers for stage 6 come from three runs on the same machine; treat differences under 5% as noise.

1. Reproduce the slow path with a fixed seed.
2. Add a timing span around each sub-step.
3. Remove the largest cost first, then measure again.

```ts
export function summarize6(rows: { ms: number }[]) {
  const sorted = [...rows].map((row) => row.ms).sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p90: at(0.9), p99: at(0.99) }
}
```

That covers every stage. The biggest single win is caching decoded samples; everything else is under 10%.
