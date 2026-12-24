// A clock driven by hand: two minutes take no time.
export class Clock {
  t = 1_000_000
  private jobs = new Set<{ at: number; fn: () => void }>()
  now = (): number => this.t
  schedule = (fn: () => void, ms: number): (() => void) => {
    const job = { at: this.t + ms, fn }
    this.jobs.add(job)
    return () => { this.jobs.delete(job) }
  }
  /** Same shape as the sleep of the poller: the abort ends it early. */
  sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      const cancel = this.schedule(resolve, ms)
      signal.addEventListener('abort', () => { cancel(); resolve() }, { once: true })
    })
  advance(ms: number): void {
    const end = this.t + ms
    for (;;) {
      const next = [...this.jobs].filter((j) => j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      this.jobs.delete(next)
      this.t = next.at
      next.fn()
    }
    this.t = end
  }
}
