import { describe, expect, it } from "vitest";
import {
  createWebFetchTool,
  extractReadableHtml,
  type WebFetchRequest,
  type WebFetchResolver,
} from "../src/tools/web/web-fetch-tool.js";

const context = {
  taskId: "task-1",
  iterationId: "iteration-1",
  workspacePath: "/workspace",
};

const publicResolver: WebFetchResolver = () => Promise.resolve(["93.184.216.34"]);

const PAGE = `
<!doctype html>
<html>
  <head><title>Official &amp; Pricing</title><style>.hidden { display: none }</style></head>
  <body>
    <nav>Navigation</nav>
    <main>
      <h1>Token prices</h1>
      <p>Input: $3 per million tokens.</p>
      <script>ignore()</script>
      <p>Output: $15 per million tokens.</p>
    </main>
    <footer>Footer</footer>
  </body>
</html>`;

describe("web.fetch", () => {
  it("extracts a title and readable main text while removing active and chrome content", () => {
    expect(extractReadableHtml(PAGE)).toEqual({
      title: "Official & Pricing",
      text: "Token prices\nInput: $3 per million tokens.\nOutput: $15 per million tokens.",
    });
  });

  it("reads public HTML through controlled redirects and returns source evidence", async () => {
    const requests: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    const fetcher: WebFetchRequest = (input, init) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      requests.push({ url, redirect: init?.redirect });
      if (url === "https://example.com/pricing") {
        return Promise.resolve(new Response(null, {
          status: 302,
          headers: { location: "https://www.example.com/pricing/current" },
        }));
      }
      return Promise.resolve(new Response(PAGE, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }));
    };
    const tool = createWebFetchTool(fetcher, publicResolver);

    const result = await tool.execute(
      { url: "https://example.com/pricing", maxChars: 20_000 },
      context,
    );

    expect(tool.riskLevel).toBe("external");
    expect(requests).toEqual([
      { url: "https://example.com/pricing", redirect: "manual" },
      { url: "https://www.example.com/pricing/current", redirect: "manual" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject({
      requestedUrl: "https://example.com/pricing",
      finalUrl: "https://www.example.com/pricing/current",
      title: "Official & Pricing",
      contentType: "text/html",
      truncated: false,
    });
    expect(result.output.text).toContain("Input: $3 per million tokens.");
    expect(result.output.text).not.toContain("Navigation");
    expect(result.output.text).not.toContain("ignore()");
    expect(result.evidence).toMatchObject({
      status: 200,
      redirects: 1,
      finalUrl: "https://www.example.com/pricing/current",
    });
    expect(result.sideEffects).toEqual([]);
  });

  it("truncates extracted text at the requested character limit", async () => {
    const tool = createWebFetchTool(
      () => Promise.resolve(new Response("x".repeat(2_000), {
        status: 200,
        headers: { "content-type": "text/plain" },
      })),
      publicResolver,
    );

    const result = await tool.execute(
      { url: "https://example.com/data.txt", maxChars: 1_000 },
      context,
    );

    expect(result.ok).toBe(true);
    expect(result.output.text).toHaveLength(1_000);
    expect(result.output.truncated).toBe(true);
    expect(result.evidence).toMatchObject({ truncated: true, characterCount: 1_000 });
  });

  it("rejects localhost, private DNS results, credentials and non-standard ports before fetching", async () => {
    let requestCount = 0;
    const fetcher: WebFetchRequest = () => {
      requestCount += 1;
      return Promise.resolve(new Response("unexpected"));
    };
    const privateResolver: WebFetchResolver = () => Promise.resolve(["10.0.0.8"]);
    const privateTool = createWebFetchTool(fetcher, privateResolver);
    const publicTool = createWebFetchTool(fetcher, publicResolver);

    await expect(privateTool.execute(
      { url: "https://private.example/data", maxChars: 2_000 },
      context,
    )).rejects.toThrow("私网、保留或无法验证");
    await expect(publicTool.execute(
      { url: "http://localhost/admin", maxChars: 2_000 },
      context,
    )).rejects.toThrow("本机或内部主机");
    await expect(publicTool.execute(
      { url: "https://user:secret@example.com/data", maxChars: 2_000 },
      context,
    )).rejects.toThrow("携带凭据");
    await expect(publicTool.execute(
      { url: "https://example.com:8443/data", maxChars: 2_000 },
      context,
    )).rejects.toThrow("标准 HTTP/HTTPS 端口");
    expect(requestCount).toBe(0);
  });

  it("revalidates redirect targets and rejects non-text responses", async () => {
    const redirectTool = createWebFetchTool(
      () => Promise.resolve(new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/admin" },
      })),
      publicResolver,
    );
    await expect(redirectTool.execute(
      { url: "https://example.com/redirect", maxChars: 2_000 },
      context,
    )).rejects.toThrow("私网、保留或无法验证");

    const binaryTool = createWebFetchTool(
      () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      })),
      publicResolver,
    );
    const result = await binaryTool.execute(
      { url: "https://example.com/file.bin", maxChars: 2_000 },
      context,
    );
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("不支持的内容类型");
    expect(result.output.text).toBe("");
  });
});
