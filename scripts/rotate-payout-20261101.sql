-- 平台自有 agent 的 payout_address 改到收费冷钱包（0x1663ed8ebd398aead19fea2ee676fad4bfffbdcb）。
--
-- 范围（2026-11-01 实际执行，UPDATE 7）：
--   central/-2                    Actora 基础助理          （已单独执行一次）
--   base/1123065                  Base Market Test Agent   （DB 原值 = 泄露地址）
--   bsc/382297, 382332            BSC Market Test Agent / E2E 联调测试专家（DB 原值 = BSC 部署者 0x8017…）
--   bsc/382399, 382407, 382411, 382416   李雷-InjectTest / jef（DB 原值 = 旧 collector 0xA5e3…）
--
-- 未动：其余 15 行 agents.payout_address 属外部开发者。
--   PUT /api/v1/agents/:chain/:id/payout 要求 agent owner 自己签名；绕过 API 直改 SQL
--   等于把别人的收款打给平台。
--
-- ⚠️ 已知数据问题：DB 的 agents.owner / legacy_agent_id 存在索引滞后——
--   例：base/1123065 的 DB owner 是 0x978e…2C4，但链上 canonical 注册表
--   `0x8004A169…a432` 的 agentId=1 的 tokenURI 属于第三方（ClawNews），
--   即 DB 的 legacy_agent_id 与链上 canonical id 不可直接映射。
--   本次按用户明确指示执行；后续应以链上 ownerOf 为准修索引再复核归属。
--
-- 执行（生产，pocketx-prod）：
--   ssh pocketx-prod "sudo docker exec -i agentx-pg \
--     psql -U agentx -d agentx_conversation -v ON_ERROR_STOP=1" < rotate-payout-20261101.sql
--
-- 回滚：把下列 id 的 payout_address 改回 NULL 或各自的 owner。

\echo '--- 预检：本次涉及的行 ---'
SELECT chain, id, legacy_agent_id, name, source, lower(owner) AS db_owner, payout_address
  FROM agents
 WHERE (chain = 'central')
    OR (chain = 'base' AND id = 1123065)
    OR (chain = 'bsc' AND id IN (382297, 382332, 382399, 382407, 382411, 382416))
 ORDER BY chain, id;

BEGIN;

UPDATE agents
   SET payout_address = '0x1663ed8ebd398aead19fea2ee676fad4bfffbdcb',
       updated_at = now()
 WHERE (chain = 'central')
    OR (chain = 'base' AND id = 1123065)
    OR (chain = 'bsc' AND id IN (382297, 382332, 382399, 382407, 382411, 382416));

COMMIT;

\echo '--- 复核：仍指向旧地址的行（应为 0 行）---'
SELECT chain, id, name, payout_address
  FROM agents
 WHERE lower(coalesce(payout_address, '')) IN (
         '0x978e92477ff613c307e25bf0ed1d50e9483782c4',
         '0xa5e36e1d04ba9ae91c17ef01997c89322d5ae6ff'
       )
 ORDER BY chain, id;

\echo '--- 复核：已指向冷钱包的行 ---'
SELECT chain, id, name, payout_address
  FROM agents
 WHERE lower(payout_address) = '0x1663ed8ebd398aead19fea2ee676fad4bfffbdcb'
 ORDER BY chain, id;
