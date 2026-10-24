// ---------------------------------------------------------------------------
// pm2 cluster instance gate
// ---------------------------------------------------------------------------
// pm2 cluster injects NODE_APP_INSTANCE=0/1/... per worker. Chain-polling jobs
// must only run on one worker: two workers would double Keel RPC consumption
// and compete on the same DB cursors. Unset (single process / tests / scripts)
// is treated as the primary instance.
// ---------------------------------------------------------------------------

export function isPrimaryInstance(): boolean {
  const instance = process.env.NODE_APP_INSTANCE
  return instance === undefined || instance === '' || instance === '0'
}
