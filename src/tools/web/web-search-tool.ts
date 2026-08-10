import { z } from "zod";
import type { Tool } from "../registry/types.js";

const WebSearchInputSchema = z.object({
  query: z.string().trim().min(2).max(500),
  limit: z.number().int().min(1).max(10).default(5),
});

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchOutput {
  query: string;
  provider: "duckduckgo";
  results: WebSearchResult[];
}

export type WebSearchFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: "\"",
};

function decodeHtml(value: string): string {
  return value
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (_match, entity: string) => {
      const normalized = entity.toLowerCase();
      if (normalized.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      }
      if (normalized.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      }
      return HTML_ENTITIES[normalized] ?? `&${entity};`;
    })
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function attribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "iu"));
  return match?.[2] ?? null;
}

function resultUrl(rawUrl: string): string | null {
  try {
    const url = new URL(decodeHtml(rawUrl), "https://duckduckgo.com");
    if (url.hostname === "duckduckgo.com" && url.pathname === "/l/") {
      const target = url.searchParams.get("uddg");
      if (target) return resultUrl(target);
    }
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function parseDuckDuckGoResults(html: string, limit: number): WebSearchResult[] {
  const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/giu)]
    .filter((match) => {
      const className = attribute(match[0], "class") ?? "";
      return className.split(/\s+/u).includes("result__a");
    });
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < anchors.length && results.length < limit; index += 1) {
    const anchor = anchors[index];
    if (!anchor) continue;
    const href = attribute(anchor[0], "href");
    const url = href ? resultUrl(href) : null;
    if (!url || seen.has(url)) continue;
    const title = decodeHtml(anchor[0]);
    if (!title) continue;
    const segmentEnd = anchors[index + 1]?.index ?? html.length;
    const segment = html.slice((anchor.index ?? 0) + anchor[0].length, segmentEnd);
    const snippetTag = segment.match(
      /<(?:a|div|span)\b[^>]*class\s*=\s*(["'])[^"']*\bresult__snippet\b[^"']*\1[^>]*>[\s\S]*?<\/(?:a|div|span)>/iu,
    );
    seen.add(url);
    results.push({
      title,
      url,
      snippet: snippetTag ? decodeHtml(snippetTag[0]) : "",
    });
  }
  return results;
}

export function createWebSearchTool(fetcher: WebSearchFetch = fetch): Tool<
  z.infer<typeof WebSearchInputSchema>,
  WebSearchOutput
> {
  return {
    name: "web.search",
    description: "搜索互联网中的公开网页。用于获取最新资料、官方来源和外部事实；输入查询词与最多 10 条结果，不支持任意 URL 请求或外部写入。",
    inputSchema: WebSearchInputSchema,
    riskLevel: "external",
    async execute(input) {
      const startedAt = Date.now();
      const endpoint = new URL("https://html.duckduckgo.com/html/");
      endpoint.searchParams.set("q", input.query);
      const response = await fetcher(endpoint, {
        method: "GET",
        headers: {
          accept: "text/html,application/xhtml+xml",
          "user-agent": "finish-one-thing/0.1 web-search",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        return {
          ok: false,
          output: { query: input.query, provider: "duckduckgo", results: [] },
          summary: `网页搜索失败：HTTP ${response.status}`,
          durationMs: Date.now() - startedAt,
          evidence: {
            provider: "duckduckgo",
            endpoint: endpoint.origin,
            status: response.status,
          },
          sideEffects: [],
        };
      }
      const results = parseDuckDuckGoResults(await response.text(), input.limit);
      return {
        ok: results.length > 0,
        output: { query: input.query, provider: "duckduckgo", results },
        summary: results.length > 0
          ? `网页搜索返回 ${results.length} 条结果`
          : "网页搜索未返回可解析结果",
        durationMs: Date.now() - startedAt,
        evidence: {
          provider: "duckduckgo",
          endpoint: endpoint.origin,
          resultCount: results.length,
          sourceUrls: results.map((result) => result.url),
        },
        sideEffects: [],
      };
    },
  };
}

export const webSearchTool = createWebSearchTool();
