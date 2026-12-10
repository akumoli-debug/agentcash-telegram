import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppDatabase } from "../src/db/client.js";
import {
  SkillExecutor,
  canonicalizeJson,
  makeUpstreamIdempotencyKey,
  usdcToCents
} from "../src/agentcash/skillExecutor.js";
import { ExecutionReconciler } from "../src/workers/executionReconciler.js";
import type { AppConfig } from "../src/config.js";
import type { AppLogger } from "../src/lib/logger.js";
import { AgentCashClient } from "../src/agentcash/agentcashClient.js";
import type { WalletManager } from "../src/wallets/walletManager.js";
import type { UserRow, WalletRow } from "../src/db/client.js";
import { QuoteError, SpendingCapError, InsufficientBalanceError } from "../src/lib/errors.js";
import type { LockHandle, LockManager } from "../src/lib/lockManager.js";

const MASTER_KEY = Buffer.alloc(32, 42).toString("base64");

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    TELEGRAM_BOT_TOKEN: "test-token",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent" as const,
    BOT_MODE: "polling" as const,
    WEBHOOK_PATH: "/tg",
    WEBHOOK_HOST: "0.0.0.0",
    WEBHOOK_PORT: 3000,
    AGENTCASH_COMMAND: "agentcash",
    AGENTCASH_ARGS: "agentcash@0.14.3",
    agentcashArgs: ["agentcash@0.14.3"],
    AGENTCASH_TIMEOUT_MS: 5000,
    DEFAULT_SPEND_CAP_USDC: 0.5,
    HARD_SPEND_CAP_USDC: 5,
    ALLOW_HIGH_VALUE_CALLS: false,
    ALLOW_UNQUOTED_DEV_CALLS: false,
    PENDING_CONFIRMATION_TTL_SECONDS: 300,
    RATE_LIMIT_MAX_PER_MINUTE: 100,
    RATE_LIMIT_MAX_PER_HOUR: 1000,
    AGENTCASH_HOME_ROOT: "/tmp/agentcash-test",
    ROUTER_CONFIDENCE_THRESHOLD: 0.75,
    ROUTER_TIMEOUT_MS: 5000,
    OPENAI_ROUTER_MODEL: "gpt-4o-mini",
    ANTHROPIC_ROUTER_MODEL: "claude-haiku-4-5-20251001",
    MASTER_ENCRYPTION_KEY: MASTER_KEY,
    ...overrides
  } as AppConfig;
}

const silentLogger: AppLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger
} as unknown as AppLogger;

class FailingReleaseLockManager implements LockManager {
  private releaseCount = 0;

  async acquire(key: string, _ttlMs: number): Promise<LockHandle> {
    return { key, token: "test-token" };
  }

  async release(_handle: LockHandle): Promise<void> {
    this.releaseCount += 1;
    if (this.releaseCount >= 2) {
      throw new Error("release failed");
    }
  }

  async withLock<T>(key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const handle = await this.acquire(key, _ttlMs);
    try {
      return await fn();
    } finally {
      await this.release(handle);
    }
  }
}

function makeWalletRow(overrides: Partial<WalletRow> = {}): WalletRow {
  return {
    id: "wal_test",
    kind: "user",
    owner_user_id: "usr_test",
    owner_group_id: null,
    home_dir_hash: "testhash",
    address: "0xABCDEF1234567890",
    network: "base",
    deposit_link: null,
    wallet_ref: "testhash",
    signer_backend: "local_cli",
    public_address: "0xABCDEF1234567890",
    active_key_version: 1,
    encrypted_private_key: "v1.iv.tag.ct",
    status: "active",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides
  };
}

function makeUserRow(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: "usr_test",
    telegram_user_id: "12345",
    username: null,
    first_name: null,
    last_name: null,
    cap_enabled: 1,
    default_spend_cap_usdc: 0.5,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides
  };
}

function makeAgentCashClient(overrides: Partial<AgentCashClient> = {}): AgentCashClient {
  return {
    checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 1, raw: {} }),
    fetchJson: vi.fn().mockResolvedValue({ raw: {}, data: { results: [] }, actualCostCents: 1, txHash: "0xtx" }),
    getBalance: vi.fn().mockResolvedValue({ usdcBalance: 10, raw: {} }),
    ensureWallet: vi.fn().mockResolvedValue({ address: "0xABC", encryptedPrivateKey: "v1.iv.tag.ct", raw: {} }),
    getDepositInfo: vi.fn().mockResolvedValue({ address: "0xABC", raw: {} }),
    getHomeDir: vi.fn().mockReturnValue("/tmp/test"),
    extractImageUrl: vi.fn().mockReturnValue(undefined),
    extractJobId: vi.fn().mockReturnValue(undefined),
    extractJobLink: vi.fn().mockReturnValue(undefined),
    pollJob: vi.fn(),
    healthCheck: vi.fn().mockResolvedValue(undefined),
    ...overrides
  } as unknown as AgentCashClient;
}

function makeWalletManager(userRow: UserRow, walletRow: WalletRow, overrides: Partial<WalletManager> = {}): WalletManager {
  return {
    getOrCreateWalletForTelegramUser: vi.fn().mockResolvedValue({ user: userRow, wallet: walletRow }),
    getExistingUser: vi.fn().mockReturnValue(userRow),
    getConfirmationCap: vi.fn().mockReturnValue(0.5),
    getSpendCap: vi.fn().mockReturnValue(0.5),
    updateUserCap: vi.fn(),
    getBalance: vi.fn(),
    getDepositAddress: vi.fn(),
    getDepositQrDataUrl: vi.fn(),
    ...overrides
  } as unknown as WalletManager;
}

function makeExecutor(db: AppDatabase, config: AppConfig, agentcash?: Partial<AgentCashClient>, walletMgr?: Partial<WalletManager>) {
  const user = makeUserRow();
  const wallet = makeWalletRow();
  const ac = makeAgentCashClient(agentcash);
  const wm = makeWalletManager(user, wallet, walletMgr);
  return new SkillExecutor(db, wm, ac, silentLogger, config);
}

const baseContext = {
  telegramId: "12345",
  telegramChatId: "12345"
};

describe("Phase 1 - Quote failure does not execute", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("keeps Exa's exact quote through confirmation, payment and the transaction ledger", async () => {
    const challenge = {
      x402Version: 2,
      accepts: [{
        scheme: "exact", network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "4000"
      }]
    };
    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, {
      status: 402,
      headers: { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") }
    }));
    const url = "https://api.exa.ai/search";
    const query = "find Exa docs";
    const body = { query, numResults: 5, type: "neural" };
    const config = makeConfig({ CUSTODY_MODE: "local_cli" });
    const client = new AgentCashClient(config);
    // Only the subprocess is mocked. Exercise the real argument builder and receipt parser.
    const cli = vi.spyOn(client as unknown as {
      runJsonCommand(args: string[], input: unknown): Promise<Record<string, unknown>>
    }, "runJsonCommand").mockResolvedValue({
      success: true,
      data: { results: [{ title: "Exa docs", url: "https://exa.ai/docs" }] },
      metadata: { protocol: "x402", network: "base", price: "$0.004", payment: { success: true, transactionHash: "0xreceipt" } }
    });
    const executor = makeExecutor(db, config, {
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 0.004, raw: {} }),
      fetchJson: client.fetchJson.bind(client)
    });
    try {
      const pending = await executor.execute("exa", query, { ...baseContext, forceConfirmation: true });
      if (pending.type !== "confirmation_required") throw new Error("expected confirmation");
      expect(probe).toHaveBeenCalledWith(url, expect.objectContaining({ method: "POST" }));
      expect(JSON.parse(String(probe.mock.calls[0]?.[1]?.body))).toEqual(body);
      expect(pending.text).toContain("0.004 USDC");
      expect(db.getQuote(pending.quoteId)).toMatchObject({ endpoint: url, skill: "research", quoted_micro_usdc: 4000, quoted_cost_cents: 1 });
      expect(cli).not.toHaveBeenCalled();
      const result = await executor.executeApprovedQuote(pending.quoteId, baseContext);
      expect(result.text).toContain("Exa docs");
      expect(cli.mock.calls[0]?.[0]).toEqual(["fetch", url, "--payment-protocol", "x402", "--payment-network", "base",
        "--max-amount", "0.004", "-m", "POST", "-b", db.getQuote(pending.quoteId)!.canonical_request_json]);
      expect(db.sqlite.prepare("SELECT endpoint, quoted_price_usdc, actual_price_usdc, tx_hash FROM transactions").get()).toEqual({
        endpoint: url, quoted_price_usdc: 0.004, actual_price_usdc: 0.004, tx_hash: "0xreceipt"
      });
      await expect(executor.executeApprovedQuote(pending.quoteId, baseContext)).rejects.toThrow(QuoteError);
      expect(cli).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
    }
  });

  it("blocks /exa when Exa offers only another chain, including in unquoted dev mode", async () => {
    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      x402Version: 2, accepts: [{ scheme: "exact", network: "solana:mainnet", asset: "USDC", amount: "4000" }]
    }, { status: 402 }));
    const fetchJson = vi.fn();
    try {
      const executor = makeExecutor(db, makeConfig({ ALLOW_UNQUOTED_DEV_CALLS: true }), { fetchJson });
      await expect(executor.execute("exa", "example search", baseContext)).rejects.toThrow(QuoteError);
      expect(fetchJson).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });

  it("does not execute when checkEndpoint fails (safe fail)", async () => {
    const executor = makeExecutor(db, makeConfig({ ALLOW_UNQUOTED_DEV_CALLS: false }), {
      checkEndpoint: vi.fn().mockRejectedValue(new Error("CLI error"))
    });

    await expect(
      executor.execute("research", "x402 protocol", baseContext)
    ).rejects.toThrow(QuoteError);

    const preflights = db.sqlite.prepare("SELECT * FROM preflight_attempts").all() as Array<{ failure_stage: string }>;
    expect(preflights).toHaveLength(1);
    expect(preflights[0]!.failure_stage).toBe("quote");
    const transactions = db.sqlite.prepare("SELECT * FROM transactions").all();
    expect(transactions).toHaveLength(0);
  });

  it("does not execute when price is missing from check response", async () => {
    const executor = makeExecutor(db, makeConfig({ ALLOW_UNQUOTED_DEV_CALLS: false }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: undefined, raw: {} })
    });

    await expect(
      executor.execute("research", "x402 protocol", baseContext)
    ).rejects.toThrow(QuoteError);

    const preflights = db.sqlite.prepare("SELECT * FROM preflight_attempts").all() as Array<{ failure_stage: string }>;
    expect(preflights[0]!.failure_stage).toBe("quote");
  });
});

describe("Phase 1 - ALLOW_UNQUOTED_DEV_CALLS", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("proceeds with dev_unquoted=true when ALLOW_UNQUOTED_DEV_CALLS=true and check fails", async () => {
    const executor = makeExecutor(db, makeConfig({ ALLOW_UNQUOTED_DEV_CALLS: true, DEFAULT_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockRejectedValue(new Error("CLI error")),
      fetchJson: vi.fn().mockResolvedValue({ raw: {}, data: { results: [] }, actualCostCents: 0 })
    });

    const result = await executor.execute("research", "x402 protocol", baseContext);
    expect(result.type).toBe("completed");

    const quotes = db.sqlite.prepare("SELECT * FROM quotes").all() as Array<{ is_dev_unquoted: number }>;
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.is_dev_unquoted).toBe(1);
  });
});

describe("Phase 2 - Immutable quote records", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("creates a quote record before showing confirmation", async () => {
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 100, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(5)
    });

    const result = await executor.execute("research", "x402 protocol", {
      ...baseContext,
      forceConfirmation: true
    });
    expect(result.type).toBe("confirmation_required");

    if (result.type !== "confirmation_required") throw new Error("unreachable");
    expect(result.quoteId).toMatch(/^quo_/);

    const quote = db.getQuote(result.quoteId)!;
    expect(quote).toBeTruthy();
    expect(quote.status).toBe("pending");
    expect(quote.quoted_cost_cents).toBe(100);
    expect(quote.canonical_request_json).toContain("x402 protocol");
    expect(quote.request_hash).toBeTruthy();
  });

  it("auto-approves and executes quote that is below cap", async () => {
    const executor = makeExecutor(db, makeConfig({ DEFAULT_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 1, raw: {} }),
      fetchJson: vi.fn().mockResolvedValue({ raw: {}, data: { results: [] }, actualCostCents: 1 })
    });

    const result = await executor.execute("research", "x402 protocol", baseContext);
    expect(result.type).toBe("completed");

    const quotes = db.sqlite.prepare("SELECT * FROM quotes").all() as Array<{ status: string }>;
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.status).toBe("succeeded");
  });
});

describe("Phase 3 - Confirm replay protection", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("confirm executes exactly once", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ raw: {}, data: {}, actualCostCents: 1 });
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 25, raw: {} }),
      fetchJson
    });

    const result = await executor.execute("research", "x402 protocol", {
      ...baseContext,
      forceConfirmation: true
    });
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    const confirmed = await executor.executeApprovedQuote(result.quoteId, baseContext);
    expect(confirmed.type).toBe("completed");
    expect(fetchJson).toHaveBeenCalledTimes(1);

    const quote = db.getQuote(result.quoteId)!;
    expect(quote.status).toBe("succeeded");
  });

  it("confirm replay does not execute twice", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ raw: {}, data: {}, actualCostCents: 1 });
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 25, raw: {} }),
      fetchJson
    });

    const result = await executor.execute("research", "x402 protocol", {
      ...baseContext,
      forceConfirmation: true
    });
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    await executor.executeApprovedQuote(result.quoteId, baseContext);
    await expect(executor.executeApprovedQuote(result.quoteId, baseContext)).rejects.toThrow(QuoteError);

    expect(fetchJson).toHaveBeenCalledTimes(1);
    const preflights = db.sqlite.prepare("SELECT * FROM preflight_attempts WHERE failure_stage = 'replay'").all();
    expect(preflights).toHaveLength(1);
  });

  it("expired quote does not execute", async () => {
    const executor = makeExecutor(db, makeConfig({ PENDING_CONFIRMATION_TTL_SECONDS: 300 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 25, raw: {} })
    });

    const result = await executor.execute("research", "x402 protocol", {
      ...baseContext,
      forceConfirmation: true
    });
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    db.sqlite
      .prepare("UPDATE quotes SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), result.quoteId);

    await expect(executor.executeApprovedQuote(result.quoteId, baseContext)).rejects.toThrow(QuoteError);

    const quote = db.getQuote(result.quoteId)!;
    expect(quote.status).toBe("expired");
    const preflights = db.sqlite.prepare("SELECT * FROM preflight_attempts WHERE failure_stage = 'expired'").all();
    expect(preflights).toHaveLength(1);
  });
});

describe("Phase 5 - Concurrent confirm clicks only execute once", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("concurrent confirm clicks only execute once", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ raw: {}, data: {}, actualCostCents: 1 });
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 25, raw: {} }),
      fetchJson
    });

    const result = await executor.execute("research", "x402 protocol", {
      ...baseContext,
      forceConfirmation: true
    });
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    const [r1, r2] = await Promise.allSettled([
      executor.executeApprovedQuote(result.quoteId, baseContext),
      executor.executeApprovedQuote(result.quoteId, baseContext)
    ]);

    const fulfilled = [r1, r2].filter(r => r.status === "fulfilled");
    const rejected = [r1, r2].filter(r => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });
});

describe("Execution reconciliation", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  function createApprovedQuote() {
    const quote = db.createQuote({
      userHash: "user-hash",
      walletId: "wal_test",
      skill: "research",
      endpoint: "https://example.test",
      canonicalRequestJson: "{}",
      requestHash: "request-hash",
      quotedCostCents: 1,
      maxApprovedCostCents: 50,
      isDevUnquoted: false,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requesterUserId: "usr_test"
    });
    expect(db.atomicApproveQuote(quote.id)).toBe(true);
    return quote;
  }

  it("crash simulation leaves an executing quote with lease metadata", () => {
    const quote = createApprovedQuote();
    const upstreamIdempotencyKey = makeUpstreamIdempotencyKey({
      quoteId: quote.id,
      walletId: quote.wallet_id,
      requestHash: quote.request_hash
    });

    expect(
      db.atomicBeginQuoteExecution(quote.id, {
        leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
        upstreamIdempotencyKey
      })
    ).toBe(true);

    const executing = db.getQuote(quote.id)!;
    expect(executing.status).toBe("executing");
    expect(executing.execution_started_at).toBeTruthy();
    expect(executing.execution_lease_expires_at).toBeTruthy();
    expect(executing.execution_attempt_count).toBe(1);
    expect(executing.upstream_idempotency_key).toBe(upstreamIdempotencyKey);
  });

  it("reconciler marks expired executing quote as execution_unknown without retrying", () => {
    const quote = createApprovedQuote();
    expect(
      db.atomicBeginQuoteExecution(quote.id, {
        leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
        upstreamIdempotencyKey: "upstream-key"
      })
    ).toBe(true);

    const reconciler = new ExecutionReconciler(db, silentLogger);
    const result = reconciler.runOnce();

    expect(result).toMatchObject({ inspected: 1, markedUnknown: 1, markedSucceeded: 0 });
    const reconciled = db.getQuote(quote.id)!;
    expect(reconciled.status).toBe("execution_unknown");
    expect(reconciled.reconciliation_status).toBe("operator_review_required");
    expect(db.sqlite.prepare("SELECT * FROM transactions").all()).toHaveLength(0);
  });

  it("transaction exists so reconciler marks expired executing quote succeeded", () => {
    const quote = createApprovedQuote();
    expect(
      db.atomicBeginQuoteExecution(quote.id, {
        leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
        upstreamIdempotencyKey: "upstream-key"
      })
    ).toBe(true);
    const transaction = db.createTransaction({
      userId: "usr_test",
      walletId: "wal_test",
      telegramChatId: "user-hash",
      telegramIdHash: "user-hash",
      commandName: "research",
      skill: "research",
      endpoint: "https://example.test",
      quoteId: quote.id,
      status: "success",
      idempotencyKey: "upstream-key",
      requestHash: quote.request_hash
    }) as { id: string };

    const reconciler = new ExecutionReconciler(db, silentLogger);
    const result = reconciler.runOnce();

    expect(result).toMatchObject({ inspected: 1, markedSucceeded: 1, markedUnknown: 0 });
    const reconciled = db.getQuote(quote.id)!;
    expect(reconciled.status).toBe("succeeded");
    expect(reconciled.transaction_id).toBe(transaction.id);
  });

  it("ambiguous fetch failure is marked execution_unknown and is not retried automatically", async () => {
    const fetchJson = vi.fn().mockRejectedValue(new Error("network lost after submit"));
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 100, raw: {} }),
      fetchJson
    });

    const result = await executor.execute("research", "x402 protocol", baseContext);
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    await expect(executor.executeApprovedQuote(result.quoteId, baseContext)).rejects.toThrow(
      /network lost/
    );

    const quote = db.getQuote(result.quoteId)!;
    expect(quote.status).toBe("execution_unknown");
    expect(quote.last_execution_error).toContain("operator reconciliation required");
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(db.sqlite.prepare("SELECT * FROM transactions").all()).toHaveLength(0);
  });

  it("passes deterministic upstream idempotency key to AgentCashClient boundary", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ raw: {}, data: {}, actualCostCents: 1 });
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 100, raw: {} }),
      fetchJson
    });

    const result = await executor.execute("research", "x402 protocol", baseContext);
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    await executor.executeApprovedQuote(result.quoteId, baseContext);

    const quote = db.getQuote(result.quoteId)!;
    const expectedKey = makeUpstreamIdempotencyKey({
      quoteId: quote.id,
      walletId: quote.wallet_id,
      requestHash: quote.request_hash
    });
    expect(quote.upstream_idempotency_key).toBe(expectedKey);
    expect(fetchJson).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.any(Object),
      { idempotencyKey: expectedKey }
    );
  });

  it("release lock failure after success does not mark execution failed", async () => {
    const user = makeUserRow();
    const wallet = makeWalletRow();
    const ac = makeAgentCashClient({
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 100, raw: {} }),
      fetchJson: vi.fn().mockResolvedValue({ raw: {}, data: {}, actualCostCents: 1 })
    });
    const wm = makeWalletManager(user, wallet);
    const executor = new SkillExecutor(
      db,
      wm,
      ac,
      silentLogger,
      makeConfig(),
      new FailingReleaseLockManager()
    );

    const result = await executor.execute("research", "x402 protocol", baseContext);
    if (result.type !== "confirmation_required") throw new Error("expected confirmation");

    await expect(executor.executeApprovedQuote(result.quoteId, baseContext)).rejects.toThrow(/release failed/);

    const quote = db.getQuote(result.quoteId)!;
    expect(quote.status).toBe("succeeded");
    expect(quote.transaction_id).toBeTruthy();
  });
});

describe("Phase 5 - Concurrent /start creates one wallet", () => {
  let db: AppDatabase;

  afterEach(() => db?.close());

  it("concurrent provisioning calls result in one wallet record", async () => {
    db = new AppDatabase(":memory:");
    db.initialize();

    let callCount = 0;
    const ac = makeAgentCashClient({
      ensureWallet: vi.fn().mockImplementation(async () => {
        callCount++;
        await new Promise(r => setTimeout(r, 10));
        return { address: "0xABC", encryptedPrivateKey: "v1.iv.tag.ct", raw: {} };
      })
    });

    const config = makeConfig();
    const { WalletManager: WM } = await import("../src/wallets/walletManager.js");
    const wm = new WM(db, config, ac);

    const [r1, r2] = await Promise.allSettled([
      wm.getOrCreateWalletForTelegramUser("12345"),
      wm.getOrCreateWalletForTelegramUser("12345")
    ]);

    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("fulfilled");

    const wallets = db.sqlite.prepare("SELECT * FROM wallets WHERE owner_user_id IS NOT NULL").all();
    expect(wallets).toHaveLength(1);
    expect(callCount).toBe(1);
  });

  it("does not store Telegram username or name fields going forward", async () => {
    db = new AppDatabase(":memory:");
    db.initialize();

    const config = makeConfig();
    const ac = makeAgentCashClient();
    const { WalletManager: WM } = await import("../src/wallets/walletManager.js");
    const { createStartCommand } = await import("../src/commands/start.js");
    const wm = new WM(db, config, ac);
    const handler = createStartCommand({
      config,
      db,
      walletManager: wm,
      skillExecutor: {} as SkillExecutor
    });

    await handler({
      from: {
        id: 12345,
        username: "raw_username",
        first_name: "RawFirst",
        last_name: "RawLast"
      },
      chat: { id: 12345, type: "private" },
      message: { text: "/start", message_id: 1 },
      reply: vi.fn()
    } as never);

    const user = db.getUserByTelegramId("12345")!;
    expect(user.username).toBeNull();
    expect(user.first_name).toBeNull();
    expect(user.last_name).toBeNull();
  });
});

describe("Phase 4 - Cap exceeded logging", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("hard cap exceeded logs preflight failure and does not execute", async () => {
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 0.01 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 500, raw: {} })
    });

    await expect(
      executor.execute("research", "x402 protocol", baseContext)
    ).rejects.toThrow(SpendingCapError);

    const preflights = db.sqlite.prepare("SELECT * FROM preflight_attempts WHERE failure_stage = 'cap'").all();
    expect(preflights).toHaveLength(1);
    const transactions = db.sqlite.prepare("SELECT * FROM transactions").all();
    expect(transactions).toHaveLength(0);
  });

  it("insufficient balance logs preflight failure", async () => {
    const executor = makeExecutor(db, makeConfig(), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 200, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 0.001, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(5)
    });

    await expect(
      executor.execute("research", "x402 protocol", baseContext)
    ).rejects.toThrow(InsufficientBalanceError);

    const preflights = db.sqlite.prepare("SELECT * FROM preflight_attempts WHERE failure_stage = 'balance'").all();
    expect(preflights).toHaveLength(1);
  });

  it("allows a quote under hard cap, wallet balance, and user cap", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ raw: {}, data: { results: [] }, actualCostCents: 25 });
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 25, raw: {} }),
      fetchJson,
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(0.5)
    });

    const result = await executor.execute("research", "x402 protocol", baseContext);

    expect(result.type).toBe("completed");
    expect(fetchJson).toHaveBeenCalledTimes(1);
    const quote = db.sqlite.prepare("SELECT quoted_cost_cents FROM quotes").get() as { quoted_cost_cents: number };
    expect(quote.quoted_cost_cents).toBe(25);
  });

  it("requires confirmation above the user per-call cap before the hard cap", async () => {
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 75, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(0.5)
    });

    await expect(executor.execute("research", "x402 protocol", baseContext))
      .resolves.toMatchObject({ type: "confirmation_required" });

    expect(db.sqlite.prepare("SELECT * FROM preflight_attempts").all()).toHaveLength(0);
  });

  it("checks cents at the user cap boundary", async () => {
    expect(usdcToCents(5)).toBe(500);
    expect(usdcToCents(0.5)).toBe(50);

    const allowed = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 50, raw: {} }),
      fetchJson: vi.fn().mockResolvedValue({ raw: {}, data: { results: [] }, actualCostCents: 50 }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(0.5)
    });

    await expect(allowed.execute("research", "x402 protocol", baseContext)).resolves.toMatchObject({
      type: "completed"
    });

    db.close();
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");

    const requiresConfirmation = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 51, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(0.5)
    });

    await expect(requiresConfirmation.execute("research", "x402 protocol", baseContext)).resolves.toMatchObject({
      type: "confirmation_required"
    });
  });

  it("denies a quote above wallet balance when the user cap allows it", async () => {
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 125, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(5)
    });

    await expect(executor.execute("research", "x402 protocol", baseContext))
      .rejects.toThrow(/exceeds_wallet_balance/);

    const preflight = db.sqlite.prepare("SELECT * FROM preflight_attempts ORDER BY id DESC LIMIT 1").get() as {
      error_code: string;
      failure_stage: string;
    };
    expect(preflight.failure_stage).toBe("balance");
    expect(preflight.error_code).toBe("exceeds_wallet_balance");
  });

  it("denies a quote above the hard cap before user cap or wallet balance", async () => {
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 600, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 10, raw: {} })
    }, {
      getConfirmationCap: vi.fn().mockReturnValue(0.5)
    });

    await expect(executor.execute("research", "x402 protocol", baseContext))
      .rejects.toThrow(/hard safety cap/);

    const preflight = db.sqlite.prepare("SELECT * FROM preflight_attempts ORDER BY id DESC LIMIT 1").get() as {
      error_code: string;
      failure_stage: string;
    };
    expect(preflight.failure_stage).toBe("cap");
    expect(preflight.error_code).toBe("exceeds_hard_cap");
  });

  it("reports missing quotes as quote_missing instead of hard cap", async () => {
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: undefined, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    });

    await expect(executor.execute("research", "x402 protocol", baseContext))
      .rejects.toThrow(/quote_missing/);

    const preflight = db.sqlite.prepare("SELECT * FROM preflight_attempts ORDER BY id DESC LIMIT 1").get() as {
      error_code: string;
      failure_stage: string;
    };
    expect(preflight.failure_stage).toBe("quote");
    expect(preflight.error_code).toBe("quote_missing");
  });

  it("reports invalid quotes as quote_invalid", async () => {
    const executor = makeExecutor(db, makeConfig({ HARD_SPEND_CAP_USDC: 5 }), {
      checkEndpoint: vi.fn().mockResolvedValue({ estimatedCostCents: 0, raw: {} }),
      getBalance: vi.fn().mockResolvedValue({ usdcBalance: 1, raw: {} })
    });

    await expect(executor.execute("research", "x402 protocol", baseContext))
      .rejects.toThrow(/quote_invalid/);
  });

  it("/cap rejects values above the hard cap", async () => {
    const { runCapCommand } = await import("../src/core/commandHandlers.js");
    const updateUserCap = vi.fn();
    const replies: string[] = [];

    await expect(
      runCapCommand(
        {
          platform: "telegram",
          actorIdHash: "actor-hash",
          walletScope: {
            kind: "user",
            walletOwnerId: "12345",
            chatId: "12345",
            chatType: "private"
          },
          reply: async message => {
            replies.push(message);
          },
          replyPrivateOrEphemeral: async message => {
            replies.push(message);
          },
          confirm: async () => {}
        },
        {
          config: makeConfig({ HARD_SPEND_CAP_USDC: 5, ALLOW_HIGH_VALUE_CALLS: false }),
          db,
          walletManager: {
            updateUserCap,
            getSpendCap: vi.fn().mockReturnValue(0.5)
          } as unknown as WalletManager,
          skillExecutor: {} as SkillExecutor
        },
        "10"
      )
    ).rejects.toThrow("caps above $5.00 are disabled");

    expect(updateUserCap).not.toHaveBeenCalled();
  });
});

describe("Phase 8 - Router malformed output does not execute", () => {
  it("rejects malformed router JSON", async () => {
    const { parseRouterDecision } = await import("../src/router/routerClient.js");

    expect(() => parseRouterDecision("not json at all")).toThrow();
    expect(() => parseRouterDecision('{"skill":"hack","confidence":1}')).toThrow();
    expect(() => parseRouterDecision('{"skill":"research","confidence":2}')).toThrow();
  });

  it("returns null args for missing required fields", async () => {
    const { extractSkillInput, parseRouterDecision } = await import("../src/router/routerClient.js");

    const decision = parseRouterDecision('{"skill":"research","args":{},"confidence":0.9}');
    expect(extractSkillInput(decision)).toBeNull();
  });

  it("low confidence does not route", async () => {
    const { parseRouterDecision } = await import("../src/router/routerClient.js");

    const decision = parseRouterDecision('{"skill":"research","args":{"query":"test"},"confidence":0.3}');
    expect(decision.confidence).toBeLessThan(0.75);
  });
});

describe("Phase 9 - /history returns sanitized data", () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = new AppDatabase(":memory:");
    db.initialize();
    db.sqlite.exec("INSERT INTO users (id, telegram_user_id, cap_enabled, default_spend_cap_usdc, created_at, updated_at) VALUES ('usr_test', '12345', 1, 0.5, datetime('now'), datetime('now'))");
    db.sqlite.exec("INSERT INTO wallets (id, kind, owner_user_id, home_dir_hash, address, network, encrypted_private_key, status, created_at, updated_at) VALUES ('wal_test', 'user', 'usr_test', 'testhash', '0xABC', 'base', 'v1.iv.tag.ct', 'active', datetime('now'), datetime('now'))");
  });

  afterEach(() => db.close());

  it("returns sanitized history entries scoped by user_hash", async () => {
    const { hashTelegramId } = await import("../src/lib/crypto.js");
    const userHash = hashTelegramId("12345", MASTER_KEY);

    db.createTransaction({
      userId: "usr_test",
      walletId: "wal_test",
      telegramChatId: userHash,
      telegramIdHash: userHash,
      commandName: "research",
      skill: "research",
      status: "success",
      quotedPriceUsdc: 0.01,
      actualCostCents: 1,
      requestHash: "abcd1234efgh5678",
      requestSummary: "raw email jane@example.com should not display"
    });

    const entries = db.getHistoryForUser(userHash);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.skill).toBe("research");
    expect(entries[0]!.status).toBe("success");

    const entryJson = JSON.stringify(entries[0]);
    expect(entryJson).not.toContain("12345");
    expect(entryJson).not.toContain("username");
    expect(entryJson).not.toContain("first_name");
    expect(entryJson).not.toContain("jane@example.com");
    expect(entryJson).toContain("abcd1234efgh5678");
  });

  it("/history replies with sanitized rows and short request hashes", async () => {
    const { hashTelegramId } = await import("../src/lib/crypto.js");
    const { runHistoryCommand } = await import("../src/core/commandHandlers.js");
    const userHash = hashTelegramId("12345", MASTER_KEY);
    const replies: string[] = [];

    db.createTransaction({
      userId: "usr_test",
      walletId: "wal_test",
      telegramChatId: userHash,
      telegramIdHash: userHash,
      commandName: "enrich",
      skill: "enrich",
      status: "success",
      quotedPriceUsdc: 0.02,
      actualCostCents: 2,
      requestHash: "abcdef7890abcdef",
      requestSummary: "jane@example.com"
    });

    await runHistoryCommand(
      {
        platform: "telegram",
        actorIdHash: userHash,
        walletScope: {
          kind: "user",
          walletOwnerId: "12345",
          chatId: "12345",
          chatType: "private"
        },
        reply: async message => {
          replies.push(message);
        },
        replyPrivateOrEphemeral: async message => {
          replies.push(message);
        },
        confirm: async () => {}
      },
      {
        config: makeConfig(),
        db,
        walletManager: {} as WalletManager,
        skillExecutor: {} as SkillExecutor
      }
    );

    expect(replies[0]).toContain("Your last transactions:");
    expect(replies[0]).toContain("enrich");
    expect(replies[0]).toContain("req:abcdef7890ab");
    expect(replies[0]).not.toContain("jane@example.com");
    expect(replies[0]).not.toContain("12345");
  });

  it("different users cannot see each other's history", async () => {
    const { hashTelegramId } = await import("../src/lib/crypto.js");
    const userHash1 = hashTelegramId("12345", MASTER_KEY);
    const userHash2 = hashTelegramId("99999", MASTER_KEY);

    db.createTransaction({
      userId: "usr_test",
      walletId: "wal_test",
      telegramChatId: userHash1,
      telegramIdHash: userHash1,
      commandName: "research",
      skill: "research",
      status: "success"
    });

    const entries = db.getHistoryForUser(userHash2);
    expect(entries).toHaveLength(0);
  });
});

describe("canonicalizeJson stability", () => {
  it("produces same hash regardless of key insertion order", () => {
    const a = canonicalizeJson({ z: 1, a: 2, m: 3 });
    const b = canonicalizeJson({ a: 2, m: 3, z: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":2,"m":3,"z":1}');
  });

  it("handles nested objects deterministically", () => {
    const a = canonicalizeJson({ b: { z: 1, a: 2 }, a: [3, 1, 2] });
    const b = canonicalizeJson({ a: [3, 1, 2], b: { a: 2, z: 1 } });
    expect(a).toBe(b);
  });
});
