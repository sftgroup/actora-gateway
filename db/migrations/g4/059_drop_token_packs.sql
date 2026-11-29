-- Actora Gateway — 下线「超额 token 包」
-- ---------------------------------------------------------------------------
-- token 包（购买额外平台 LLM token 的预付费包）与「纯计量、不卖 token」的
-- 计费模型冲突：平台不再售卖任何 token，日配额耗尽即 429，不做超额续量。
--
-- 代码侧同步移除：
--   * services/token-packs.ts
--   * routes/billing.ts（该文件只服务 token-packs，整文件下线）
--   * payment-intents 的 purpose='token-pack' 分支
--   * rate-limiter 的包余额放行 / 超额扣包
--   * 前端 TokenPacksCard + useTokenPacks + 三份 i18n 词条
--
-- 033_token_packs.sql 保留不动（历史迁移不回写）。
-- ---------------------------------------------------------------------------

DROP TABLE IF EXISTS token_packs CASCADE;
