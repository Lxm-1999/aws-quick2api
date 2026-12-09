import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { resolveGatewayToolLoop } from "../src/core/gateway-tool-loop.js";
import {
  extractUrlFetchUrl,
  formatUrlFetchResult,
  GATEWAY_URL_FETCH_TOOL,
  htmlToText,
  isGatewayUrlFetchEnabled,
  isGatewayUrlFetchTool,
  resolveGatewayUrlFetchTimeoutMs,
  runGatewayUrlFetch,
  safeLookup,
  type UrlFetchDeps,
} from "../src/core/gateway-url-fetch.js";

/** The fixture server lives on loopback, so tests use a permissive policy and a pass-through lookup. */
const permissive: UrlFetchDeps = {
  isAllowedUrl: () => true,
  lookup: (host, options, cb) => dns.lookup(host, options as never, cb as never),
};

let server: http.Server;
let base = "";

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/html") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<html><head><title>Hi &amp; bye</title><style>p{}</style></head><body><script>x()</script><p>Hello</p><p>World</p></body></html>");
    } else if (url === "/json") {
      res.setHeader("content-type", "application/json");
      res.end('{"a":1}');
    } else if (url === "/gzip") {
      res.setHeader("content-type", "text/plain");
      res.setHeader("content-encoding", "gzip");
      res.end(zlib.gzipSync("zipped hello"));
    } else if (url === "/missing") {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain");
      res.end("nope");
    } else if (url === "/start") {
      res.statusCode = 302;
      res.setHeader("location", "/json");
      res.end();
    } else if (url === "/to-blocked") {
      res.statusCode = 302;
      res.setHeader("location", "/blocked");
      res.end();
    } else if (url === "/loop") {
      res.statusCode = 302;
      res.setHeader("location", "/loop");
      res.end();
    } else if (url === "/binary") {
      res.setHeader("content-type", "image/png");
      res.end(Buffer.from([1, 2, 3, 4]));
    } else if (url === "/huge") {
      res.setHeader("content-type", "text/plain");
      res.end("a".repeat(3 * 1024 * 1024));
    } else if (url === "/slow") {
      // never answers; the fetch deadline has to fire
    } else {
      res.statusCode = 500;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections?.();
  server.close();
});

describe("gateway-url-fetch: the local replacement for the blocked cloud url_fetch", () => {
  it("advertises exactly one required `url` string", () => {
    assert.equal(GATEWAY_URL_FETCH_TOOL.name, "url_fetch");
    assert.deepEqual(GATEWAY_URL_FETCH_TOOL.inputSchema.required, ["url"]);
    assert.deepEqual(Object.keys(GATEWAY_URL_FETCH_TOOL.inputSchema.properties), ["url"]);
  });

  it("recognises only its own exact tool name", () => {
    assert.equal(isGatewayUrlFetchTool("url_fetch"), true);
    assert.equal(isGatewayUrlFetchTool(" url_fetch "), true);
    assert.equal(isGatewayUrlFetchTool("web_fetch"), false);
    assert.equal(isGatewayUrlFetchTool("fetch_url"), false);
    assert.equal(isGatewayUrlFetchTool(undefined), false);
  });

  it("is on by default and switched off by GATEWAY_URL_FETCH_ENABLED", () => {
    assert.equal(isGatewayUrlFetchEnabled({}), true);
    for (const off of ["false", "0", "off", "no", " FALSE "]) {
      assert.equal(isGatewayUrlFetchEnabled({ GATEWAY_URL_FETCH_ENABLED: off }), false, off);
    }
    assert.equal(isGatewayUrlFetchEnabled({ GATEWAY_URL_FETCH_ENABLED: "true" }), true);
  });

  it("keeps the gateway tool loop on when only url_fetch is enabled", () => {
    const env = { GATEWAY_URL_FETCH_ENABLED: "true" } as NodeJS.ProcessEnv;
    assert.equal(resolveGatewayToolLoop(env).enabled, true);
  });

  it("clamps the timeout to a sane range", () => {
    assert.equal(resolveGatewayUrlFetchTimeoutMs({}), 20_000);
    assert.equal(resolveGatewayUrlFetchTimeoutMs({ GATEWAY_URL_FETCH_TIMEOUT_MS: "abc" }), 20_000);
    assert.equal(resolveGatewayUrlFetchTimeoutMs({ GATEWAY_URL_FETCH_TIMEOUT_MS: "5" }), 1_000);
    assert.equal(resolveGatewayUrlFetchTimeoutMs({ GATEWAY_URL_FETCH_TIMEOUT_MS: "999999999" }), 120_000);
    assert.equal(resolveGatewayUrlFetchTimeoutMs({ GATEWAY_URL_FETCH_TIMEOUT_MS: "3000" }), 3_000);
  });

  it("extracts the url from the model's arguments", () => {
    assert.equal(extractUrlFetchUrl({ url: " https://a.example/x " }), "https://a.example/x");
    assert.equal(extractUrlFetchUrl({ uri: "https://b.example" }), "https://b.example");
    assert.equal(extractUrlFetchUrl({ urls: ["https://c.example"] }), "https://c.example");
    assert.equal(extractUrlFetchUrl({}), "");
    assert.equal(extractUrlFetchUrl(undefined), "");
  });

  it("reduces HTML to readable text and keeps the title", () => {
    const text = htmlToText(
      "<html><head><title>T &amp; U</title><style>a{}</style></head><body><script>bad()</script><p>One</p><p>Two&nbsp;&#65;</p></body></html>",
    );
    assert.match(text, /^Title: T & U/);
    assert.match(text, /One\nTwo A/);
    assert.doesNotMatch(text, /bad\(\)|a\{\}/);
  });

  it("refuses private, loopback, credentialed and non-http URLs under the default policy", async () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://localhost:3456/health",
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.5/",
      "http://192.168.1.1/",
      "http://[::1]/",
      "file:///etc/passwd",
      "ftp://example.com/",
      ["http://", "user:pw", "@example.com/"].join(""),
      "http://intranet/",
      "not a url",
    ]) {
      const r = await runGatewayUrlFetch(url);
      assert.equal(r.ok, false, url);
      assert.equal(r.status, null, url);
      assert.match(r.error ?? "", /only public http\(s\) URLs/, url);
    }
  });

  it("reports a missing url instead of throwing", async () => {
    const r = await runGatewayUrlFetch("  ");
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /missing required `url`/);
  });

  it("safeLookup rejects a hostname that resolves to a non-public address", async () => {
    const err = await new Promise<Error | null>((resolve) => {
      safeLookup("localhost", {}, (e: unknown) => resolve((e as Error | null) ?? null));
    });
    assert.ok(err, "localhost must be refused at connect time");
    assert.match(err.message, /non-public address/);
  });

  it("fetches html and returns readable text", async () => {
    const r = await runGatewayUrlFetch(`${base}/html`, {}, permissive);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.match(r.body, /^Title: Hi & bye/);
    assert.match(r.body, /Hello\nWorld/);
    assert.doesNotMatch(r.body, /x\(\)|<p>/);
  });

  it("returns json bodies verbatim", async () => {
    const r = await runGatewayUrlFetch(`${base}/json`, {}, permissive);
    assert.equal(r.ok, true);
    assert.equal(r.body, '{"a":1}');
    assert.match(r.contentType, /application\/json/);
  });

  it("decodes gzip responses", async () => {
    const r = await runGatewayUrlFetch(`${base}/gzip`, {}, permissive);
    assert.equal(r.ok, true);
    assert.equal(r.body, "zipped hello");
  });

  it("reports non-2xx as not ok but still returns the body", async () => {
    const r = await runGatewayUrlFetch(`${base}/missing`, {}, permissive);
    assert.equal(r.ok, false);
    assert.equal(r.status, 404);
    assert.equal(r.body, "nope");
    assert.match(formatUrlFetchResult(r), /status: 404 \(not ok\)/);
  });

  it("follows a redirect and reports the final url", async () => {
    const r = await runGatewayUrlFetch(`${base}/start`, {}, permissive);
    assert.equal(r.ok, true);
    assert.equal(r.finalUrl, `${base}/json`);
    assert.equal(r.body, '{"a":1}');
  });

  it("audits every redirect hop, not just the first url", async () => {
    const r = await runGatewayUrlFetch(`${base}/to-blocked`, {}, {
      ...permissive,
      isAllowedUrl: (u) => !u.includes("/blocked"),
    });
    assert.equal(r.ok, false);
    assert.equal(r.finalUrl, `${base}/blocked`);
    assert.match(r.error ?? "", /only public http\(s\) URLs/);
  });

  it("stops a redirect loop", async () => {
    const r = await runGatewayUrlFetch(`${base}/loop`, {}, permissive);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /too many redirects/);
  });

  it("does not dump binary content", async () => {
    const r = await runGatewayUrlFetch(`${base}/binary`, {}, permissive);
    assert.equal(r.ok, true);
    assert.match(r.body, /non-text content \(image\/png, 4 bytes\)/);
  });

  it("caps oversized bodies and says so", async () => {
    const r = await runGatewayUrlFetch(`${base}/huge`, {}, permissive);
    assert.equal(r.ok, true);
    assert.equal(r.truncated, true);
    assert.equal(r.body.length, 30_000);
    assert.match(formatUrlFetchResult(r), /\[gateway: content truncated\]$/);
  });

  it("gives up at the deadline instead of hanging", async () => {
    const started = Date.now();
    const r = await runGatewayUrlFetch(`${base}/slow`, { GATEWAY_URL_FETCH_TIMEOUT_MS: "1000" }, permissive);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /timed out/);
    assert.ok(Date.now() - started < 5_000);
  });

  it("formats a failure as a single gateway line plus the url", () => {
    const text = formatUrlFetchResult({
      ok: false,
      status: null,
      finalUrl: "https://x.example/",
      contentType: "",
      body: "",
      truncated: false,
      error: "ENOTFOUND: boom",
    });
    assert.equal(text, "[gateway: url_fetch failed: ENOTFOUND: boom]\nurl: https://x.example/");
  });
});
