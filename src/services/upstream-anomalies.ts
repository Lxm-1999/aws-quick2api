/**
 * Lightweight, zero-PII, bounded-memory aggregator for upstream protocol & rotation anomalies.
 * Surfaced on `GET /v1/admin/overview` under `upstreamAnomalies` so new upstream tool names,
 * container path changes, empty-turn spikes, or sticky-affinity escapes are immediately visible.
 */

export type UpstreamAnomalyKind =
  | "cloud_tool_path_blocked"
  | "fast_cloud_hijack_retry"
  | "empty_upstream_turn"
  | "content_filter_soft_fail"
  | "sticky_affinity_evicted";

export interface UpstreamAnomalyBreakdownItem {
  key: string;
  count: number;
}

export interface UpstreamAnomalyCounterSnapshot {
  total: number;
  last1h: number;
  last24h: number;
  lastAt: string | null;
  topBreakdown: UpstreamAnomalyBreakdownItem[];
}

export interface UpstreamAnomaliesSnapshot {
  windowHours: 24;
  totals: Record<UpstreamAnomalyKind, number>;
  last1h: Record<UpstreamAnomalyKind, number>;
  last24h: Record<UpstreamAnomalyKind, number>;
  details: Record<UpstreamAnomalyKind, UpstreamAnomalyCounterSnapshot>;
}

const ALL_KINDS: readonly UpstreamAnomalyKind[] = [
  "cloud_tool_path_blocked",
  "fast_cloud_hijack_retry",
  "empty_upstream_turn",
  "content_filter_soft_fail",
  "sticky_affinity_evicted",
];

const MAX_BREAKDOWN_KEYS = 32;
const MAX_MINUTE_BUCKETS = 120;
const MAX_HOURLY_BUCKETS = 48;

interface InternalAnomalyState {
  total: number;
  lastAtMs: number;
  minutely: Map<number, number>;
  hourly: Map<number, number>;
  breakdown: Map<string, number>;
}

const stateByKind = new Map<UpstreamAnomalyKind, InternalAnomalyState>();

function ensureState(kind: UpstreamAnomalyKind): InternalAnomalyState {
  let st = stateByKind.get(kind);
  if (!st) {
    st = {
      total: 0,
      lastAtMs: 0,
      minutely: new Map<number, number>(),
      hourly: new Map<number, number>(),
      breakdown: new Map<string, number>(),
    };
    stateByKind.set(kind, st);
  }
  return st;
}

function sanitizeBreakdownKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw
    .trim()
    .replace(/[^A-Za-z0-9_.:/-]/g, "_")
    .slice(0, 64);
  return clean || undefined;
}

/**
 * Increments a zero-PII upstream anomaly counter (and optional enum/tool breakdown tag).
 */
export function recordUpstreamAnomaly(
  kind: UpstreamAnomalyKind,
  detailKey?: string,
  nowMs = Date.now(),
): void {
  const st = ensureState(kind);
  st.total += 1;
  st.lastAtMs = Math.max(st.lastAtMs, nowMs);

  const minBucket = Math.floor(nowMs / 60_000);
  st.minutely.set(minBucket, (st.minutely.get(minBucket) ?? 0) + 1);
  if (st.minutely.size > MAX_MINUTE_BUCKETS) {
    const minKeepMin = minBucket - 59;
    for (const m of st.minutely.keys()) {
      if (m < minKeepMin) st.minutely.delete(m);
    }
  }

  const hourBucket = Math.floor(nowMs / 3_600_000);
  st.hourly.set(hourBucket, (st.hourly.get(hourBucket) ?? 0) + 1);
  if (st.hourly.size > MAX_HOURLY_BUCKETS) {
    const minKeep = hourBucket - 23;
    for (const h of st.hourly.keys()) {
      if (h < minKeep) st.hourly.delete(h);
    }
  }

  const safeKey = sanitizeBreakdownKey(detailKey);
  if (safeKey) {
    if (st.breakdown.has(safeKey)) {
      st.breakdown.set(safeKey, (st.breakdown.get(safeKey) ?? 0) + 1);
    } else {
      // Reserve 1 slot for the `"other"` overflow bucket so total map cardinality never exceeds MAX_BREAKDOWN_KEYS.
      const distinctNonOther = st.breakdown.size - (st.breakdown.has("other") ? 1 : 0);
      if (safeKey !== "other" && distinctNonOther < MAX_BREAKDOWN_KEYS - 1) {
        st.breakdown.set(safeKey, 1);
      } else {
        st.breakdown.set("other", (st.breakdown.get("other") ?? 0) + 1);
      }
    }
  }
}

export function getUpstreamAnomaliesSnapshot(nowMs = Date.now()): UpstreamAnomaliesSnapshot {
  const curMin = Math.floor(nowMs / 60_000);
  const curHour = Math.floor(nowMs / 3_600_000);
  const totals = {} as Record<UpstreamAnomalyKind, number>;
  const last1h = {} as Record<UpstreamAnomalyKind, number>;
  const last24h = {} as Record<UpstreamAnomalyKind, number>;
  const details = {} as Record<UpstreamAnomalyKind, UpstreamAnomalyCounterSnapshot>;

  for (const kind of ALL_KINDS) {
    const st = stateByKind.get(kind);
    if (!st) {
      totals[kind] = 0;
      last1h[kind] = 0;
      last24h[kind] = 0;
      details[kind] = { total: 0, last1h: 0, last24h: 0, lastAt: null, topBreakdown: [] };
      continue;
    }
    let h1 = 0;
    for (const [m, cnt] of st.minutely.entries()) {
      if (m < curMin - 59) {
        st.minutely.delete(m);
        continue;
      }
      if (m <= curMin) h1 += cnt;
    }
    let h24 = 0;
    for (const [h, cnt] of st.hourly.entries()) {
      if (h < curHour - 23) {
        st.hourly.delete(h);
        continue;
      }
      if (h <= curHour) h24 += cnt;
    }
    const topBreakdown = [...st.breakdown.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([key, count]) => ({ key, count }));
    totals[kind] = st.total;
    last1h[kind] = h1;
    last24h[kind] = h24;
    details[kind] = {
      total: st.total,
      last1h: h1,
      last24h: h24,
      lastAt: st.lastAtMs > 0 ? new Date(st.lastAtMs).toISOString() : null,
      topBreakdown,
    };
  }

  return {
    windowHours: 24,
    totals,
    last1h,
    last24h,
    details,
  };
}

export function resetUpstreamAnomalies(): void {
  stateByKind.clear();
}
