-- 030_a2a_payment_pay_options.sql
-- AItrader REQ-2: awaiting_payment 事件携带支付引导（prepay + sessionKey）。
-- 记录任务挂起时可用的付款选项，供前端渲染「预存 / 授权 Session Key 自动扣费」按钮。
ALTER TABLE a2a_task_results ADD COLUMN IF NOT EXISTS payment_pay_options JSONB;
