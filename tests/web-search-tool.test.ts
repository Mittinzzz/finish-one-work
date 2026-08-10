import { describe, expect, it } from "vitest";
import {
  createWebSearchTool,
  parseDuckDuckGoResults,
  type WebSearchFetch,
} from "../src/tools/web/web-search-tool.js";

const SEARCH_HTML = `
  <div class="result">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpricing&amp;rut=abc">
      Example &amp; Pricing
    </a>
    <a class="result__snippet">Official token pricing &lt;updated&gt; today.</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://example.org/benchmarks">Benchmark Results</a>
    <div class="result__snippet">Common model benchmark scores.</div>
  </div>
`;

describe("web.search", () => {
  it("parses titles, canonical result URLs and snippets", () => {
    expect(parseDuckDuckGoResults(SEARCH_HTML, 5)).toEqual([
      {
        title: "Example & Pricing",
        url: "https://example.com/pricing",
        snippet: "Official token pricing <updated> today.",
      },
      {
        title: "Benchmark Results",
        url: "https://example.org/benchmarks",
        snippet: "Common model benchmark scores.",
      },
    ]);
  });

  it("queries only the fixed search endpoint and returns external read evidence", async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const fetcher: WebSearchFetch = (input, init) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      requests.push({ url, method: init?.method });
      return Promise.resolve(new Response(SEARCH_HTML, {
        status: 200,
        headers: { "content-type": "text/html" },
      }));
    };
    const tool = createWebSearchTool(fetcher);

    const result = await tool.execute(
      { query: "latest model token pricing", limit: 1 },
      { taskId: "task-1", iterationId: "iteration-1", workspacePath: "/workspace" },
    );

    expect(tool.riskLevel).toBe("external");
    expect(requests).toHaveLength(1);
    const requested = new URL(requests[0]?.url ?? "");
    expect(requested.origin).toBe("https://html.duckduckgo.com");
    expect(requested.pathname).toBe("/html/");
    expect(requested.searchParams.get("q")).toBe("latest model token pricing");
    expect(requests[0]?.method).toBe("GET");
    expect(result.ok).toBe(true);
    expect(result.output.results).toHaveLength(1);
    expect(result.evidence).toMatchObject({
      provider: "duckduckgo",
      resultCount: 1,
      sourceUrls: ["https://example.com/pricing"],
    });
    expect(result.sideEffects).toEqual([]);
  });

  it("returns a structured failure for a non-success HTTP response", async () => {
    const tool = createWebSearchTool(() =>
      Promise.resolve(new Response("blocked", { status: 503 })),
    );
    const result = await tool.execute(
      { query: "model pricing", limit: 5 },
      { taskId: "task-1", iterationId: "iteration-1", workspacePath: "/workspace" },
    );

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("HTTP 503");
    expect(result.output.results).toEqual([]);
    expect(result.evidence).toMatchObject({ status: 503 });
  });
});