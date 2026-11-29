// ---------------------------------------------------------------------------
// Actora Gateway — MCP Tool Definitions (split from mcp.ts, R7)
// ---------------------------------------------------------------------------
// Declarative list of all 52 Actora MCP tools with input schemas. Consumed by
// the MCP router (tools/list) and by the tool executor (name validation).
// ---------------------------------------------------------------------------

interface MCPTool {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
}

function commonArgs(): Record<string, unknown> {
  return {
    chain: { type: 'string', description: 'Chain: "bsc" (default) | "ethereum" | "base". Sepolia testnet is not supported.', enum: ['bsc', 'ethereum', 'base'] },
  }
}

const MCP_TOOLS: MCPTool[] = [
  // ── IdentityRegistry ────────────────────────────────────────────────────
  {
    name: 'actora_identity_list',
    description: 'List all Agent IDs owned by a wallet address on BSC, Ethereum or Base.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), ownerAddress: { type: 'string', description: 'Ethereum wallet address (0x...)' } }, required: ['ownerAddress'] },
  },
  {
    name: 'actora_identity_get',
    description: 'Get agent details — tokenURI, metadata, existence.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent numeric ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_identity_list_all',
    description: 'List all agents with structured metadata (name, capabilities, skills, isActive). Supports ID-range, active-only and capability filters — same as SDK getAllAgents.',
    inputSchema: {
      type: 'object',
      properties: {
        ...commonArgs(),
        fromId: { type: 'integer', description: 'Start Agent ID (default 1)' },
        toId: { type: 'integer', description: 'End Agent ID (default: last agent)' },
        activeOnly: { type: 'boolean', description: 'Only return isActive=true agents' },
        capabilities: { type: 'string', description: 'Comma-separated capability filter, e.g. "trading,analysis"' },
      },
    },
  },
  {
    name: 'actora_identity_metadata',
    description: 'Get structured metadata for one agent: name, description, capabilities, skills, isActive, createdAt.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent numeric ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_identity_exists',
    description: 'Check whether an agent ID exists on-chain.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_identity_total_count',
    description:
      'Total number of agents registered. On canonical registries this is the platform-indexed whitelist size ' +
      '(`scope: "whitelist"`), not the chain-wide total; other registries return `scope: "registry"`.',
    inputSchema: { type: 'object', properties: { ...commonArgs() } },
  },
  {
    name: 'actora_identity_register',
    description: 'Register a new Agent on-chain. WRITE operation — returns tx payload.',
    inputSchema: {
      type: 'object',
      properties: {
        ...commonArgs(),
        tokenURI: { type: 'string', description: 'IPFS URI (ipfs://...)' },
        encryptedPayloadCid: { type: 'string', description: 'IPFS CID of encrypted payload' },
        eciesEncryptedKey: { type: 'string', description: 'Hex ECIES-encrypted AES key' },
      },
      required: ['tokenURI', 'encryptedPayloadCid', 'eciesEncryptedKey'],
    },
  },

  // ── SubscriptionManager ─────────────────────────────────────────────────
  {
    name: 'actora_subscription_plans',
    description: 'Get plan details: price, period, pay token, trial days.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), planId: { type: 'integer', description: 'Plan ID' } }, required: ['planId'] },
  },
  {
    name: 'actora_subscription_check',
    description: 'Check if a wallet has an active subscription for an agent.',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), subscriberAddress: { type: 'string', description: 'Wallet address' }, agentId: { type: 'integer', description: 'Agent ID' } },
      required: ['subscriberAddress', 'agentId'],
    },
  },
  {
    name: 'actora_subscription_detail',
    description: 'Full subscription detail including trial info, plan, usage and billing dates.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), subscriptionId: { type: 'integer', description: 'Subscription ID' } }, required: ['subscriptionId'] },
  },
  {
    name: 'actora_subscription_my_list',
    description: 'List all subscription IDs for a wallet.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), userAddress: { type: 'string', description: 'Wallet address' } }, required: ['userAddress'] },
  },
  {
    name: 'actora_subscription_subscribe',
    description:
      'Get the browser link to subscribe to a plan. The on-chain subscription is signed by the ' +
      'subscriber wallet in the browser — this tool moves no funds and does not subscribe by itself, ' +
      'so never report it as completed. Open authorizeUrl, then verify with actora_subscription_my_list.',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), planId: { type: 'integer', description: 'Plan ID' } },
      required: ['planId'],
    },
  },
  {
    name: 'actora_subscription_cancel',
    description: 'Cancel a subscription. WRITE operation.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), subscriptionId: { type: 'integer', description: 'Subscription ID' } }, required: ['subscriptionId'] },
  },
  {
    name: 'actora_subscription_release',
    description: 'Deprecated: ERC8004SubscriptionManager settles payments on subscribe/renew, so there is no escrow to release.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), subscriptionId: { type: 'integer', description: 'Subscription ID' } }, required: ['subscriptionId'] },
  },
  {
    name: 'actora_subscription_fee',
    description: 'Get current platform fee in bps.',
    inputSchema: { type: 'object', properties: { ...commonArgs() } },
  },
  {
    name: 'actora_subscription_create_plan',
    description: 'Create a subscription plan for an agent. WRITE operation. period is one of "day" | "week" | "month" | "quarter" | "year"; planType 0=subscription (default), 1=usage-based, 2=hybrid.',
    inputSchema: {
      type: 'object',
      properties: {
        ...commonArgs(),
        agentId: { type: 'integer', description: 'Agent ID' },
        name: { type: 'string', description: 'Plan name (required on-chain; defaults to "Plan #<agentId>")' },
        description: { type: 'string', description: 'Plan description' },
        planType: { type: 'integer', description: '0=subscription (default), 1=usage-based, 2=hybrid' },
        price: { type: 'string', description: 'Recurring price in wei/token units (required unless planType=1)' },
        usagePrice: { type: 'string', description: 'Per-use price (required when planType is 1 or 2)' },
        period: { type: 'string', description: '"day" | "week" | "month" | "quarter" | "year"' },
        payToken: { type: 'string', description: 'ERC20 token address; omit for native ETH' },
        maxUsage: { type: 'string', description: 'Max usage per billing period (0 = unlimited)' },
        totalUsageLimit: { type: 'string', description: 'Total usage limit (0 = unlimited)' },
      },
      required: ['agentId', 'period'],
    },
  },

  // ── Centralized agents (C-6, off-chain gateway DB) ─────────────────────
  {
    name: 'actora_central_agent_list',
    description: 'List centralized agents (source="central", off-chain, negative IDs — NOT on-chain NFTs). Returns subscription plans from central_plans with the same structure as on-chain plans. Public read.',
    inputSchema: {
      type: 'object',
      properties: {
        activeOnly: { type: 'boolean', description: 'Only return is_active=true agents' },
        category: { type: 'string', description: 'Category filter, e.g. "finance"' },
        capabilities: { type: 'string', description: 'Comma-separated capability filter, e.g. "chat,trading"' },
        page: { type: 'integer', description: 'Page number (default 1)' },
        pageSize: { type: 'integer', description: 'Page size (default 50, max 100)' },
      },
    },
  },
  {
    name: 'actora_central_subscription_check',
    description: 'Check whether a wallet has an active subscription for a centralized agent (negative agentId). Resolves off-chain fiat/x402 records first (resolveAccess), same rail as the in-app subscription flow. Public read.',
    inputSchema: {
      type: 'object',
      properties: {
        subscriber: { type: 'string', description: 'Wallet address (0x...)' },
        agentId: { type: 'integer', description: 'Centralized agent ID (negative)' },
      },
      required: ['subscriber', 'agentId'],
    },
  },
  {
    name: 'actora_central_agent_create',
    description: 'Create a centralized agent (source="central", off-chain, negative ID — NOT an on-chain NFT). Requires access_token (registered-user JWT). A default 1 OXA/month plan is created automatically; adjust it later with actora_central_agent_update. WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Agent name (required)' },
        description: { type: 'string', description: 'Agent description' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags' },
        capabilities: { type: 'array', items: { type: 'string' }, description: 'Capabilities, e.g. ["chat","trading"]' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Skill names' },
        category: { type: 'string', description: 'Category, e.g. "finance"' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['name', 'access_token'],
    },
  },
  {
    name: 'actora_central_agent_update',
    description: 'Update a centralized agent you own (PATCH semantics — only provided fields change). Requires access_token (registered-user JWT). WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'integer', description: 'Centralized agent ID (negative)' },
        name: { type: 'string', description: 'Agent name' },
        description: { type: 'string', description: 'Agent description' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags' },
        capabilities: { type: 'array', items: { type: 'string' }, description: 'Capabilities' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Skill names' },
        category: { type: 'string', description: 'Category' },
        isActive: { type: 'boolean', description: 'List (true) or delist (false) the agent' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['agentId', 'access_token'],
    },
  },
  {
    name: 'actora_central_subscription_subscribe',
    description: 'Subscribe to a centralized agent via the x402 rail. Requires access_token (registered-user JWT). First call (without txHash) returns the payment instruction (amountWei / payTo / network); after the wallet completes the on-chain x402 transfer, call again with the resulting txHash to verify and activate the subscription.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'integer', description: 'Centralized agent ID (negative)' },
        subscriber: { type: 'string', description: 'Buyer wallet address (0x...)' },
        period: { type: 'string', description: '"day" | "week" | "month" | "year" (default "month")' },
        priceWei: { type: 'string', description: 'Plan price in wei (overrides the default active plan price)' },
        txHash: { type: 'string', description: 'x402 on-chain payment tx hash — include to verify and activate' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['agentId', 'subscriber', 'access_token'],
    },
  },

  // ── A2AProtocol ─────────────────────────────────────────────────────────
  {
    name: 'actora_a2a_create_task',
    description: 'Create an on-chain A2A task. WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), targetAgentId: { type: 'integer', description: 'Target agent ID' }, taskType: { type: 'string', description: 'e.g. audit, analyze' }, inputData: { type: 'string', description: 'JSON input' } },
      required: ['targetAgentId', 'taskType', 'inputData'],
    },
  },
  {
    name: 'actora_a2a_get_task',
    description: 'Get A2A task details.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), taskId: { type: 'integer', description: 'Task ID' } }, required: ['taskId'] },
  },
  {
    name: 'actora_a2a_complete_task',
    description: 'Complete a task on-chain. WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), taskId: { type: 'integer', description: 'Task ID' }, outputData: { type: 'string', description: 'JSON output' } },
      required: ['taskId', 'outputData'],
    },
  },
  {
    name: 'actora_a2a_my_tasks',
    description: 'Get all task IDs for a wallet.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), userAddress: { type: 'string', description: 'Wallet address' } }, required: ['userAddress'] },
  },
  {
    name: 'actora_a2a_agent_card',
    description: 'Get agent A2A card: name, capabilities, supported tasks.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_agent_call',
    description:
      'Call a published agent and return its reply. Free agents (no subscription plan and no ' +
      'per-call price) can be called without access_token by guest callers (L0). ' +
      'Platform-owned agents (negative agentId, chain=central) are included in Actora monthly plans: ' +
      'pass X-Api-Key from a paid plan; otherwise the result is error="platform_plan_required" with ' +
      'paymentPageUrl where you can buy a plan and get a key. ' +
      'Paid third-party agents are paid per call in USDC direct to the publisher (no platform escrow). ' +
      'Two ways to get access: (a) an active subscription for the agent allows calls with no ' +
      'per-call payment; (b) external x402 clients get a 402 challenge with accepts[].payTo = the ' +
      "publisher's payout address; transfer the USDC, then retry this tool with payment_tx=<txHash> " +
      '(or the X-PAYMENT header) — one transaction covers exactly one call. ' +
      'When payment is not authorized yet the result is error="payment_required" with payTo / token / amount — ' +
      'pay, then retry this tool with the same refId.',
    inputSchema: {
      type: 'object',
      properties: {
        ...commonArgs(),
        agentId: { type: 'integer', description: 'Published agent ID (positive on-chain id; negative = platform-owned agent, requires a paid plan)' },
        input: { type: 'string', description: 'Request or instruction sent to the agent' },
        refId: { type: 'string', description: 'Idempotency key for this call; reuse it when retrying after payment' },
        payment_tx: { type: 'string', description: 'x402 direct payment: txHash of the USDC transfer to accepts[].payTo (one tx per call)' },
        access_token: { type: 'string', description: 'Gateway JWT — optional: free agents work as a guest, paid agents may pay via x402 instead' },
      },
      required: ['agentId', 'input'],
    },
  },

  // ── ReputationRegistry ──────────────────────────────────────────────────
  {
    name: 'actora_reputation_rate',
    description: 'Rate an agent (1-5). WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' }, rating: { type: 'integer', description: '1-5' }, comment: { type: 'string', description: 'Review' } },
      required: ['agentId', 'rating'],
    },
  },
  {
    name: 'actora_reputation_get',
    description: 'Average rating and review count.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_reputation_reviews',
    description: 'All reviews with reviewer, rating, comment, timestamp.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },

  // ── Agent spec / config（平台 DB：agent_specs）───────────────────────────
  {
    name: 'actora_config_get',
    description: 'Read an agent spec/config value by key from the platform DB (not the on-chain ConfigurationRegistry).',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' }, configKey: { type: 'string', description: 'Config key (name | description | category | tags | capabilities | skills | card)' } },
      required: ['agentId', 'configKey'],
    },
  },
  {
    name: 'actora_config_list',
    description: 'List all agent spec/config values for an agent from the platform DB.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_config_set',
    description: 'Config writes are owner-signed on the platform API (PATCH /api/v1/agents/:chain/:id); returns instructions. WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' }, key: { type: 'string' }, value: { type: 'string' }, dataType: { type: 'string', enum: ['string', 'number', 'boolean', 'json'] } },
      required: ['agentId', 'key', 'value'],
    },
  },

  // ── Endpoints（平台 DB：agent_endpoints）─────────────────────────────────
  {
    name: 'actora_endpoint_list',
    description: 'All registered endpoints from the platform DB (includes pending/failed).',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_endpoint_active',
    description: 'Only live endpoints from the platform DB.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_endpoint_best_mcp',
    description: 'Best available MCP endpoint URL from the platform DB.',
    inputSchema: { type: 'object', properties: { ...commonArgs(), agentId: { type: 'integer', description: 'Agent ID' } }, required: ['agentId'] },
  },
  {
    name: 'actora_endpoint_status',
    description: 'Owner-level endpoint health across all your agents — liveness counts (live / failed / pending / delisted), last probe result and retry time. Requires access_token (owner JWT).',
    inputSchema: {
      type: 'object',
      properties: { access_token: { type: 'string', description: 'Gateway JWT — owner auth (required)' } },
      required: ['access_token'],
    },
  },

  // ── Gateway ─────────────────────────────────────────────────────────────
  {
    name: 'actora_gateway_tenant',
    description: 'Get tenant profile, plan, quota. Requires access_token (registered-user JWT); `Authorization: Bearer` is injected automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        access_token: { type: 'string', description: 'Gateway JWT token (registered-user auth)' },
        // 历史参数名，仍兼容。
        accessToken: { type: 'string', description: 'Deprecated alias of access_token' },
      },
    },
  },
  {
    name: 'actora_gateway_health',
    description: 'Gateway health + chain contract addresses (BSC / Ethereum / Base).',
    inputSchema: { type: 'object', properties: {} },
  },
  // ── Gateway Conversation & Tasks (P8/P9) ────────────────────────────
  // R14: all conversation/task tools require tenant auth via
  // `access_token` (registered-user JWT) only. B-end integration keys
  // (`actora_...`) cannot call MCP — they are limited to the REST chat service.
  {
    name: 'actora_gateway_chat',
    description: 'Single-turn conversation with an agent (SSE stream collected into a reply). Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'User message' },
        agent_id: { type: 'integer', description: 'Agent ID (omit when using inline prompt)' },
        prompt: { type: 'string', description: 'Inline mode: caller-supplied system prompt (bypasses agent lookup)' },
        history: { type: 'array', description: 'Optional conversation history [{role, content}]' },
        tenant_key_id: { type: 'string', description: 'BYOK: id of a stored tenant-owned API key' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['message'],
    },
  },
  {
    name: 'actora_gateway_create_session',
    description: 'Create a conversation session (dialog container; idempotent). Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'integer', description: 'Agent ID' },
        title: { type: 'string', description: 'Optional session title' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
    },
  },
  {
    name: 'actora_gateway_create_task',
    description: 'Create a background task in a session (returns immediately with taskId; queued→running→done). May return 403 PARALLEL_TASKS_DISABLED. Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (from actora_gateway_create_session)' },
        message: { type: 'string', description: 'Task instruction' },
        agent_id: { type: 'integer', description: 'Agent ID (omit when using inline prompt)' },
        prompt: { type: 'string', description: 'Inline mode: caller-supplied system prompt' },
        tenant_key_id: { type: 'string', description: 'BYOK: id of a stored tenant-owned API key' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['session_id', 'message'],
    },
  },
  {
    name: 'actora_gateway_get_task',
    description: 'Get task detail by id (status, result, error). Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'actora_gateway_list_tasks',
    description: 'List all tasks of a session. Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'actora_gateway_cancel_task',
    description: 'Cancel a task (queued → cancelled; running → aborted; terminal states are idempotent). Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID' },
        access_token: { type: 'string', description: 'Gateway JWT — registered-user auth (required)' },
      },
      required: ['task_id'],
    },
  },
  // ── Marketplace listing / endpoint (developer-facing) ───────────────────
  {
    name: 'actora_listing_get',
    description: 'Get the marketplace listing for an agent: visibility, pricing type, USD price, payment link. Public read — works for on-chain agents and centralized (negative) agentIds.',
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', description: 'Chain or "central" for off-chain agents', enum: ['bsc', 'ethereum', 'base', 'central'] },
        agentId: { type: 'integer', description: 'Agent ID (negative for centralized agents)' },
      },
      required: ['chain', 'agentId'],
    },
  },
  {
    name: 'actora_listing_set',
    description: 'Publish or update a listing (visibility / pricing / payment link) and register the agent endpoint with a liveness probe in one call. Requires access_token (owner JWT). Omit endpoint for a platform-hosted centralized agent (negative agentId). WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', description: 'Chain or "central"', enum: ['bsc', 'ethereum', 'base', 'central'] },
        agentId: { type: 'integer', description: 'Agent ID (negative for centralized agents)' },
        endpoint: { type: 'string', description: 'Agent endpoint URL (a2a or mcp). Omit/empty = platform-hosted (central only)' },
        protocol: { type: 'string', description: 'Endpoint protocol (default a2a)', enum: ['a2a', 'mcp'] },
        visibility: { type: 'string', description: 'Marketplace visibility', enum: ['public', 'unlisted'] },
        pricingType: { type: 'string', description: 'Pricing model', enum: ['subscription', 'per_call', 'free'] },
        priceUsdCents: { type: 'integer', description: 'USD cents (required when pricingType=per_call)' },
        paymentLinkUrl: { type: 'string', description: 'Publisher-hosted fiat checkout link (platform does not collect)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Up to 10 discovery tags' },
        access_token: { type: 'string', description: 'Gateway JWT — owner auth (required)' },
      },
      required: ['chain', 'agentId', 'access_token'],
    },
  },
  {
    name: 'actora_listing_price',
    description: 'Update pricing for an existing listing (subscription / per_call / free + USD cents). Requires access_token (owner JWT). WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', description: 'Chain or "central"', enum: ['bsc', 'ethereum', 'base', 'central'] },
        agentId: { type: 'integer', description: 'Agent ID' },
        pricingType: { type: 'string', description: 'Pricing model', enum: ['subscription', 'per_call', 'free'] },
        priceUsdCents: { type: 'integer', description: 'USD cents (required when pricingType=per_call)' },
        access_token: { type: 'string', description: 'Gateway JWT — owner auth (required)' },
      },
      required: ['chain', 'agentId', 'access_token'],
    },
  },
  {
    name: 'actora_listing_delist',
    description: 'Remove a listing (delist) and mark its endpoints as delisted. Requires access_token (owner JWT). WRITE operation.',
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', description: 'Chain or "central"', enum: ['bsc', 'ethereum', 'base', 'central'] },
        agentId: { type: 'integer', description: 'Agent ID' },
        access_token: { type: 'string', description: 'Gateway JWT — owner auth (required)' },
      },
      required: ['chain', 'agentId', 'access_token'],
    },
  },
  {
    name: 'actora_endpoint_probe',
    description: 'Re-probe the primary endpoint of a listed agent (a2a or mcp) and return the liveness result. Requires access_token (owner JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', description: 'Chain or "central"', enum: ['bsc', 'ethereum', 'base', 'central'] },
        agentId: { type: 'integer', description: 'Agent ID' },
        access_token: { type: 'string', description: 'Gateway JWT — owner auth (required)' },
      },
      required: ['chain', 'agentId', 'access_token'],
    },
  },

  {
    name: 'actora_payload_key_list',
    description: 'List payload-key records for an agent you own (public key, mode, chain, export count — never the private key). Requires access_token. Exporting/decrypting keys is not exposed over MCP.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'integer', description: 'Agent ID' },
        chain: { type: 'string', description: 'Optional chain filter', enum: ['bsc', 'ethereum', 'base'] },
        access_token: { type: 'string', description: 'Gateway JWT — owner auth (required)' },
      },
      required: ['agentId', 'access_token'],
    },
  },

  // ── Tenant (B-side) ─────────────────────────────────────────────────────
  {
    name: 'actora_tenant_plans',
    description: 'List platform plans for B-side tenants (Free / Pro / Enterprise: quota, rate limit, concurrency, BYOK). Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        access_token: { type: 'string', description: 'Gateway JWT (required)' },
      },
      required: ['access_token'],
    },
  },
  {
    name: 'actora_tenant_usage',
    description: 'Token/tool-call usage summary and daily timeline for the current tenant. Requires access_token (registered-user JWT).',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Lookback window in days (1..365, default 30)' },
        access_token: { type: 'string', description: 'Gateway JWT (required)' },
      },
      required: ['access_token'],
    },
  },
]

// ── Directory metadata ──────────────────────────────────────────────────────
// Claude's Connectors Directory requires a `title` plus `readOnlyHint` /
// `destructiveHint` on every tool; Cursor and Glama surface the same fields.
// Kept in one table so a new tool cannot ship without hints —
// `test/mcp-directory.test.ts` asserts full coverage.

interface MCPToolHints {
  title: string
  /** No side effects on chain, database or user quota. */
  readOnly: boolean
  /** Irreversible or overwriting write (payment, cancellation, deletion). */
  destructive: boolean
}

const TOOL_HINTS: Record<string, MCPToolHints> = {
  // Identity
  actora_identity_list: { title: 'List Agents by Owner', readOnly: true, destructive: false },
  actora_identity_get: { title: 'Get Agent', readOnly: true, destructive: false },
  actora_identity_list_all: { title: 'List All Agents', readOnly: true, destructive: false },
  actora_identity_metadata: { title: 'Get Agent Metadata', readOnly: true, destructive: false },
  actora_identity_exists: { title: 'Check Agent Exists', readOnly: true, destructive: false },
  actora_identity_total_count: { title: 'Count Registered Agents', readOnly: true, destructive: false },
  actora_identity_register: { title: 'Register Agent', readOnly: false, destructive: false },
  // Subscriptions
  actora_subscription_plans: { title: 'Get Subscription Plan', readOnly: true, destructive: false },
  actora_subscription_check: { title: 'Check Subscription', readOnly: true, destructive: false },
  actora_subscription_detail: { title: 'Get Subscription Detail', readOnly: true, destructive: false },
  actora_subscription_my_list: { title: 'List My Subscriptions', readOnly: true, destructive: false },
  actora_subscription_subscribe: { title: 'Subscribe to Plan', readOnly: false, destructive: false },
  actora_subscription_cancel: { title: 'Cancel Subscription', readOnly: false, destructive: true },
  actora_subscription_release: { title: 'Release Subscription (Deprecated)', readOnly: false, destructive: false },
  actora_subscription_fee: { title: 'Get Platform Fee', readOnly: true, destructive: false },
  actora_subscription_create_plan: { title: 'Create Subscription Plan', readOnly: false, destructive: false },
  // Centralised agents
  actora_central_agent_list: { title: 'List Central Agents', readOnly: true, destructive: false },
  actora_central_subscription_check: { title: 'Check Central Subscription', readOnly: true, destructive: false },
  actora_central_agent_create: { title: 'Create Central Agent', readOnly: false, destructive: false },
  actora_central_agent_update: { title: 'Update Central Agent', readOnly: false, destructive: true },
  actora_central_subscription_subscribe: { title: 'Subscribe Central Agent', readOnly: false, destructive: true },
  // A2A
  actora_a2a_create_task: { title: 'Create A2A Task', readOnly: false, destructive: false },
  actora_a2a_get_task: { title: 'Get A2A Task', readOnly: true, destructive: false },
  actora_a2a_complete_task: { title: 'Complete A2A Task', readOnly: false, destructive: true },
  actora_a2a_my_tasks: { title: 'List My A2A Tasks', readOnly: true, destructive: false },
  actora_a2a_agent_card: { title: 'Get Agent A2A Card', readOnly: true, destructive: false },
  actora_agent_call: { title: 'Call Agent (Pay Per Call)', readOnly: false, destructive: false },
  // Reputation
  actora_reputation_rate: { title: 'Rate Agent', readOnly: false, destructive: true },
  actora_reputation_get: { title: 'Get Agent Rating', readOnly: true, destructive: false },
  actora_reputation_reviews: { title: 'List Agent Reviews', readOnly: true, destructive: false },
  // Config
  actora_config_get: { title: 'Get Agent Config', readOnly: true, destructive: false },
  actora_config_list: { title: 'List Agent Config', readOnly: true, destructive: false },
  actora_config_set: { title: 'Set Agent Config', readOnly: false, destructive: true },
  // Endpoints
  actora_endpoint_list: { title: 'List Agent Endpoints', readOnly: true, destructive: false },
  actora_endpoint_active: { title: 'List Live Endpoints', readOnly: true, destructive: false },
  actora_endpoint_best_mcp: { title: 'Get Best MCP Endpoint', readOnly: true, destructive: false },
  actora_endpoint_status: { title: 'Get Endpoint Health', readOnly: true, destructive: false },
  actora_endpoint_probe: { title: 'Probe Agent Endpoint', readOnly: false, destructive: false },
  // Gateway / tenant
  actora_gateway_tenant: { title: 'Get Tenant Profile', readOnly: true, destructive: false },
  actora_gateway_health: { title: 'Gateway Health', readOnly: true, destructive: false },
  actora_gateway_chat: { title: 'Chat with Agent', readOnly: false, destructive: false },
  actora_gateway_create_session: { title: 'Create Chat Session', readOnly: false, destructive: false },
  actora_gateway_create_task: { title: 'Create Background Task', readOnly: false, destructive: false },
  actora_gateway_get_task: { title: 'Get Task', readOnly: true, destructive: false },
  actora_gateway_list_tasks: { title: 'List Session Tasks', readOnly: true, destructive: false },
  actora_gateway_cancel_task: { title: 'Cancel Task', readOnly: false, destructive: true },
  // Listings
  actora_listing_get: { title: 'Get Marketplace Listing', readOnly: true, destructive: false },
  actora_listing_set: { title: 'Publish or Update Listing', readOnly: false, destructive: true },
  actora_listing_price: { title: 'Update Listing Price', readOnly: false, destructive: true },
  actora_listing_delist: { title: 'Delist Agent', readOnly: false, destructive: true },
  // Keys and B-side tenant
  actora_payload_key_list: { title: 'List Payload Keys', readOnly: true, destructive: false },
  actora_tenant_plans: { title: 'List Tenant Plans', readOnly: true, destructive: false },
  actora_tenant_usage: { title: 'Get Tenant Usage', readOnly: true, destructive: false },
}

/**
 * Hints attached to `tools/list`. Unknown names fall back to the conservative
 * pair (write + destructive) so a missing entry fails safe rather than telling
 * a client that a write tool is read-only.
 */
function toolHintsFor(name: string): MCPToolHints {
  return TOOL_HINTS[name] ?? { title: name, readOnly: false, destructive: true }
}

/** B 端（租户）工具子集：对话 / 会话 / 任务 / 套餐 / 用量。 */
const TENANT_TOOL_NAMES = new Set([
  'actora_gateway_chat',
  'actora_gateway_tenant',
  'actora_gateway_create_session',
  'actora_gateway_create_task',
  'actora_gateway_get_task',
  'actora_gateway_list_tasks',
  'actora_gateway_cancel_task',
  'actora_tenant_plans',
  'actora_tenant_usage',
])

/** 开发者工具子集：平台能力减去 B 端子集。 */
const PLATFORM_TOOL_NAMES = new Set(MCP_TOOLS.map(t => t.name).filter(n => !TENANT_TOOL_NAMES.has(n)))

export { MCP_TOOLS, PLATFORM_TOOL_NAMES, TENANT_TOOL_NAMES, toolHintsFor }
export type { MCPTool, MCPToolHints }
