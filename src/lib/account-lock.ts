// ---------------------------------------------------------------------------
// Actora Gateway — 智能账户级串行锁
// ---------------------------------------------------------------------------
// 同一 (subscriber, chain) 的智能账户只有一条 EntryPoint nonce 序列：
//   · buildSessionUserOp 每次都从链上读当前 nonce，两个请求并发读会拿到同一个值
//     → 后广播的那笔必然被 bundler 拒绝（表现为偶发「支付凭证未确认」）；
//   · authorizeSpend 是「读用量 → 放行 → 付款 → 记账」，并发下两个请求会同时
//     通过次数/额度校验（TOCTOU），导致次数超发。
// 因此把「策略校验 → 签发 → 上链确认 → 记账」整段按账户串行化。
//
// 锁必须持有到收据确认：只串行到广播为止不够 —— 先广播的那笔还没上链时，
// 后一笔仍会读到旧 nonce。
//
// 部署形态为 pm2 fork 单进程（与 aa-renewal 的 inFlight 同一前提），进程内
// FIFO 队列即可。多实例部署时需在此处叠加 pg_advisory_lock 才能跨进程生效。
// ---------------------------------------------------------------------------

/** 进程内排队尾（key → 最后一个等待者的 promise） */
const tails = new Map<string, Promise<void>>()

/** 账户锁 key：所有对同一智能账户签发 UserOp 的路径必须使用同一个 key。 */
export function accountLockKey(subscriber: string, chain: string): string {
  return `${subscriber.toLowerCase()}:${chain.toLowerCase()}`
}

/**
 * 在同一账户锁内执行 fn（FIFO）。
 * @param timeoutMs 等锁上限；超时抛错（避免请求无限挂起）。默认 180s，
 *                  大于单笔 UserOp 的收据轮询上限（150s）。
 */
export async function withAccountLock<T>(
  key: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  // 后来者在 prev 之后等 gate；同步入队，保证排队顺序与调用顺序一致。
  const tail = prev.then(() => gate)
  tails.set(key, tail)

  const timeoutMs = opts.timeoutMs ?? 180_000
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      prev,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`account lock timeout after ${timeoutMs}ms (${key})`)), timeoutMs)
        timer.unref?.()
      }),
    ])
    return await fn()
  } finally {
    if (timer) clearTimeout(timer)
    release()
    // 仅在仍是队尾时回收，避免删掉后来者刚挂上的链。
    if (tails.get(key) === tail) tails.delete(key)
  }
}
