import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeDialogPrefixHashes } from "../src/utils/hash.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import type { QuickPlanQuotaView } from "../src/services/quota-service.js";

/**
 * Three behaviours that came out of the peer-project comparison and were real, user-visible defects:
 *
 *  1. `overage_monthly` — the official client treats "monthly pool empty but overage still has
 *     capacity" as NOT spent (`plugin/qbs.mjs:159`). Ignoring the third window made the gateway answer
 *     429 `quota_exhausted` for accounts that could still serve (false circuit-break).
 *  2. `usage_blocked` — the frame carries the server's own `resume_in_minutes`. Not reading it meant
 *     the account cooled down for a provisional 5h window instead of the reported minutes.
 *  3. Prefix-hash tool signature — seeding the hash with `TOOLS:<sig>` broke the warm chain whenever
 *     the client added/removed a tool, forcing a full cold replay even though the next frame re-sends
 *     the whole schema block in `custom_prompt`.
 */

const pool = () =>
  new UpstreamKeyPool({
    quickTokens: ["oauth:account-a"],
    disabledQuickTokens: [],
    keyLabels: {},
    keyProxies: {},
    keyAutoDisabled: {},
    keyCooldownMs: 30_000,
    lbStrategy: "round-robin",
    sessionAffinityEnabled: false,
    sessionAffinityTtlMs: 60_000,
    autoDisableExhaustedKeys: false,
    incognitoMode: true,
    envFilePath: undefined,
  } as never);

const quotaView = (
  monthlyRemainingPercent: number,
  overage?: { remainingPercent: number | null },
): QuickPlanQuotaView => ({
  membershipType: "AWS_QUICK",
  sessionPool: { usedPercent: 0, remainingPercent: 100 },
  premiumApiPool: { usedPercent: 100 - monthlyRemainingPercent, remainingPercent: monthlyRemainingPercent },
  ...(overage ? { overageMonthlyPool: { usedPercent: 0, remainingPercent: overage.remainingPercent } } : {}),
  overallIncludedPlan: {
    usedPercent: 100 - monthlyRemainingPercent,
    remainingPercent: monthlyRemainingPercent,
    allowanceUsd: null,
  },
  onDemandSpend: { enabled: false, usedUsd: 0, limitUsd: null, remainingUsd: null },
});

describe("overage_monthly keeps an account usable after the monthly pool empties", () => {
  it("stays exhausted when upstream reports no overage window (silence is not capacity)", () => {
    const p = pool();
    p.updateSlotQuotaCache("oauth:account-a", undefined, quotaView(0));
    const slot = p.statusSnapshot()[0]!;
    assert.equal(slot.apiPoolExhausted, true, "no overage data must leave the monthly pool exhausted");
  });

  it("is NOT exhausted when monthly is 0% but overage still has capacity", () => {
    const p = pool();
    p.updateSlotQuotaCache("oauth:account-a", undefined, quotaView(0, { remainingPercent: 42 }));
    const slot = p.statusSnapshot()[0]!;
    assert.equal(
      slot.apiPoolExhausted,
      false,
      "monthly exhausted + overage remaining must not be reported exhausted (official client rule)",
    );
  });
});

describe("prefix hash ignores the tool-name signature", () => {
  const items = [
    { role: "user" as const, text: "Inspect foo.ts", images: [], hasTools: false },
    { role: "assistant" as const, text: "Looks good.", images: [], hasTools: false },
    { role: "user" as const, text: "Next question", images: [], hasTools: false },
  ];

  it("produces the same priorPrefixHash when the client adds a tool", () => {
    const before = computeDialogPrefixHashes({ systemPrompt: "sys", toolNamesSignature: "read_file", items });
    const after = computeDialogPrefixHashes({
      systemPrompt: "sys",
      toolNamesSignature: "read_file,write_file,web_search",
      items,
    });
    assert.equal(
      after.priorPrefixHash,
      before.priorPrefixHash,
      "a tool add/remove must not break warm_incremental — the next frame re-sends the schema block",
    );
  });
});
