import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  buildAllowLocalFolderBody,
  buildInvokeLocalToolBody,
  normalizeOutpostToolDefinitions,
  OutpostHandle,
} from "../src/aws-quick/outpost-client.js";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

const originalFetch = globalThis.fetch;
let captured: CapturedRequest[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  captured = [];
});

function mockFetch(reply: (url: string) => { status?: number; body: string }): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    captured.push({
      url,
      method: init?.method || "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const response = reply(url);
    return {
      ok: (response.status ?? 200) < 400,
      status: response.status ?? 200,
      text: async () => response.body,
      json: async () => JSON.parse(response.body),
    } as unknown as Response;
  }) as typeof fetch;
}

function fakeHandle(): OutpostHandle {
  // Bypass the private constructor; the tested methods only need `port` and
  // `instanceToken`, which are assigned onto the prototype backed object.
  const handle = Object.create(OutpostHandle.prototype) as Record<string, unknown>;
  handle.port = 18780;
  handle.instanceToken = "super-secret-token";
  return handle as unknown as OutpostHandle;
}

describe("normalizeOutpostToolDefinitions", () => {
  it("maps input_schema into inputSchema", () => {
    const result = normalizeOutpostToolDefinitions([
      {
        name: "read_file",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } } },
      },
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, "read_file");
    assert.equal(result[0].description, "Read a file");
    assert.deepEqual(result[0].inputSchema, {
      type: "object",
      properties: { path: { type: "string" } },
    });
  });

  it("maps camelCase inputSchema into inputSchema", () => {
    const result = normalizeOutpostToolDefinitions([
      { name: "list_dir", inputSchema: { type: "object", properties: {} } },
    ]);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].inputSchema, { type: "object", properties: {} });
  });

  it("prefers input_schema when both field names are present", () => {
    const result = normalizeOutpostToolDefinitions([
      {
        name: "both",
        input_schema: { source: "snake" },
        inputSchema: { source: "camel" },
      },
    ]);
    assert.deepEqual(result[0].inputSchema, { source: "snake" });
  });

  it("tolerates missing fields without throwing", () => {
    const result = normalizeOutpostToolDefinitions([
      { name: "no_schema" },
      { description: "no name" },
      {},
      null,
      "not-an-object",
      123,
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, "no_schema");
    assert.deepEqual(result[0].inputSchema, {});
    assert.equal(result[0].description, undefined);
  });

  it("handles non-array input safely", () => {
    assert.deepEqual(normalizeOutpostToolDefinitions(null), []);
    assert.deepEqual(normalizeOutpostToolDefinitions(undefined), []);
    assert.deepEqual(normalizeOutpostToolDefinitions({ tools: [] }), []);
  });

  it("keeps description and drops blank names", () => {
    const result = normalizeOutpostToolDefinitions([
      { name: "   ", description: "blank" },
      { name: "valid", description: "" },
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, "valid");
    assert.equal(result[0].description, undefined);
  });
});

describe("local tool HTTP body shapes", () => {
  it("builds invoke_tool body with tool_name and arguments", () => {
    assert.deepEqual(buildInvokeLocalToolBody("run", { cmd: "ls" }), {
      tool_name: "run",
      arguments: { cmd: "ls" },
    });
  });

  it("builds allowed_folders body with path", () => {
    assert.deepEqual(buildAllowLocalFolderBody("C:\\tmp"), { path: "C:\\tmp" });
  });

  it("listLocalTools sends GET with Bearer and returns parsed tools", async () => {
    mockFetch(() => ({
      body: JSON.stringify({
        outpost_id: "op-1",
        tools: [{ name: "t", input_schema: { type: "object" } }],
      }),
    }));
    const result = await fakeHandle().listLocalTools();
    assert.equal(result.outpost_id, "op-1");
    assert.equal(result.tools.length, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, "GET");
    assert.match(captured[0].url, /\/local\/list_tools$/);
    assert.equal(captured[0].headers.Authorization, "Bearer super-secret-token");
    assert.equal(captured[0].body, undefined);
  });

  it("invokeLocalTool POSTs the exact body shape", async () => {
    mockFetch(() => ({ body: JSON.stringify({ ok: true }) }));
    const result = await fakeHandle().invokeLocalTool("echo", { text: "hi" });
    assert.deepEqual(result, { ok: true });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, "POST");
    assert.match(captured[0].url, /\/local\/invoke_tool$/);
    assert.equal(captured[0].headers["Content-Type"], "application/json");
    assert.equal(captured[0].headers.Authorization, "Bearer super-secret-token");
    assert.deepEqual(JSON.parse(captured[0].body!), {
      tool_name: "echo",
      arguments: { text: "hi" },
    });
  });

  it("getAllowedFolders sends GET to /local/allowed_folders", async () => {
    mockFetch(() => ({ body: JSON.stringify({ folders: ["/tmp"] }) }));
    const result = await fakeHandle().getAllowedFolders();
    assert.deepEqual(result, { folders: ["/tmp"] });
    assert.equal(captured[0].method, "GET");
    assert.match(captured[0].url, /\/local\/allowed_folders$/);
  });

  it("allowLocalFolder POSTs the exact body shape", async () => {
    mockFetch(() => ({ body: "OK" }));
    const result = await fakeHandle().allowLocalFolder("/tmp/new");
    assert.equal(result, "OK");
    assert.equal(captured[0].method, "POST");
    assert.match(captured[0].url, /\/local\/allowed_folders$/);
    assert.deepEqual(JSON.parse(captured[0].body!), { path: "/tmp/new" });
  });

  it("returns text when response is not JSON", async () => {
    mockFetch(() => ({ body: "plain text result" }));
    assert.equal(await fakeHandle().invokeLocalTool("t", {}), "plain text result");
  });

  it("does not leak the token in error messages on failure", async () => {
    mockFetch(() => ({ status: 500, body: "boom" }));
    await assert.rejects(
      () => fakeHandle().invokeLocalTool("t", {}),
      (err: Error) => {
        assert.equal(err.message.includes("super-secret-token"), false);
        assert.match(err.message, /\/local\/invoke_tool failed \(500\)/);
        return true;
      },
    );
  });
});
