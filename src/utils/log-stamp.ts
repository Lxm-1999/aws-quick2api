// Side-effect module: stamps single-argument JSON-object log lines with ts/pid.
// Import first in every process entry so all structured events share a timeline.
const STAMPED = Symbol.for("aws-quick2api.logStamp");
const g = globalThis as unknown as Record<symbol, boolean>;

if (!g[STAMPED]) {
  g[STAMPED] = true;
  for (const method of ["log", "info", "warn", "error"] as const) {
    const orig = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const first = args[0];
      if (args.length === 1 && typeof first === "string" && first.charCodeAt(0) === 123 /* { */) {
        try {
          const obj = JSON.parse(first);
          if (obj && typeof obj === "object" && !Array.isArray(obj) && !("ts" in obj)) {
            return orig(JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...obj }));
          }
        } catch {
          // not JSON; fall through
        }
      }
      return orig(...args);
    };
  }
}

export {};
