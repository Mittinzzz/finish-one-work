import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { z } from "zod";
import type { Tool } from "../registry/types.js";

const WebFetchInputSchema = z.object({
  url: z.string().url().max(2_048),
  maxChars: z.number().int().min(1_000).max(50_000).default(20_000),
});

const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 20_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TEXT_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "application/json",
  "application/xml",
  "text/xml",
];

export interface WebFetchOutput {
  requestedUrl: string;
  finalUrl: string;
  title: string | null;
  contentType: string;
  text: string;
  truncated: boolean;
}

export type WebFetchRequest = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type WebFetchResolver = (hostname: string) => Promise<readonly string[]>;

function decodeHtml(value: string): string {
  const named: Readonly<Record<string, string>> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: "\"",
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (_match, entity: string) => {
    const normalized = entity.toLowerCase();
    if (normalized.startsWith("#x")) {
      return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
    }
    if (normalized.startsWith("#")) {
      return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
    }
    return named[normalized] ?? `&${entity};`;
  });
}

function normalizeText(value: string): string {
  return decodeHtml(value)
    .replaceAll("\r", "")
    .replace(/[ \t\f\v]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{2,}/gu, "\n")
    .trim();
}

function stripTags(value: string): string {
  return normalizeText(
    value
      .replace(/<!--[^]*?-->/gu, " ")
      .replace(/<(script|style|noscript|svg|template|nav|footer|header|aside)\b[^>]*>[^]*?<\/\1\s*>/giu, " ")
      .replace(/<br\s*\/?\s*>/giu, "\n")
      .replace(/<\/(?:p|div|section|article|main|li|tr|h[1-6])\s*>/giu, "\n")
      .replace(/<[^>]+>/gu, " "),
  );
}

export function extractReadableHtml(html: string): { title: string | null; text: string } {
  const titleMatch = html.match(/<title\b[^>]*>([^]*?)<\/title\s*>/iu);
  const title = titleMatch?.[1] ? stripTags(titleMatch[1]) || null : null;
  const content = html.match(/<main\b[^>]*>([^]*?)<\/main\s*>/iu)?.[1]
    ?? html.match(/<article\b[^>]*>([^]*?)<\/article\s*>/iu)?.[1]
    ?? html.match(/<body\b[^>]*>([^]*?)<\/body\s*>/iu)?.[1]
    ?? html;
  return { title, text: stripTags(content) };
}

function ipv4Number(address: string): number | null {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return (((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) >>> 0;
}

function inIpv4Range(address: string, base: string, prefix: number): boolean {
  const value = ipv4Number(address);
  const network = ipv4Number(base);
  if (value === null || network === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (network & mask);
}

function isBlockedIpv4(address: string): boolean {
  return [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ].some(([base, prefix]) => inIpv4Range(address, String(base), Number(prefix)));
}

function isBlockedAddress(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0] ?? "";
  if (isIP(normalized) === 4) return isBlockedIpv4(normalized);
  if (isIP(normalized) !== 6) return true;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u)?.[1];
  if (mapped) return isBlockedIpv4(mapped);
  return normalized === "::" || normalized === "::1" || normalized.startsWith("fc") ||
    normalized.startsWith("fd") || /^fe[89ab]/u.test(normalized) || normalized.startsWith("ff");
}

async function defaultResolver(hostname: string): Promise<readonly string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

async function validatePublicUrl(url: URL, resolver: WebFetchResolver): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("web.fetch 仅允许 HTTP/HTTPS URL");
  }
  if (url.username || url.password) throw new Error("web.fetch 不允许 URL 携带凭据");
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new Error("web.fetch 仅允许标准 HTTP/HTTPS 端口");
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("web.fetch 拒绝访问本机或内部主机");
  }
  const addresses = isIP(hostname) ? [hostname] : await resolver(hostname);
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new Error("web.fetch 拒绝访问私网、保留或无法验证的地址");
  }
}

async function readLimitedBody(response: Response): Promise<{ body: string; overflow: boolean }> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new Error(`web.fetch 响应超过 ${MAX_RESPONSE_BYTES} 字节限制`);
  }
  if (!response.body) return { body: "", overflow: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return { body: body + decoder.decode(chunk.value, { stream: true }), overflow: true };
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
  body += decoder.decode();
  return { body, overflow: false };
}

function contentTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function createWebFetchTool(
  fetcher: WebFetchRequest = fetch,
  resolver: WebFetchResolver = defaultResolver,
): Tool<z.infer<typeof WebFetchInputSchema>, WebFetchOutput> {
  return {
    name: "web.fetch",
    description: "读取公开 HTTP/HTTPS 网页正文。用于打开 web.search 返回的官方或权威来源，提取可引用文本；拒绝本机、私网和非文本响应。",
    inputSchema: WebFetchInputSchema,
    riskLevel: "external",
    async execute(input) {
      const startedAt = Date.now();
      const requestedUrl = new URL(input.url);
      requestedUrl.hash = "";
      let currentUrl = requestedUrl;
      let response: Response;
      let redirects = 0;

      while (true) {
        await validatePublicUrl(currentUrl, resolver);
        const currentResponse = await fetcher(currentUrl, {
          method: "GET",
          headers: {
            accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,text/xml;q=0.9",
            "user-agent": "finish-one-thing/0.1 web-fetch",
          },
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!REDIRECT_STATUSES.has(currentResponse.status)) {
          response = currentResponse;
          break;
        }
        const location = currentResponse.headers.get("location");
        if (!location) throw new Error("web.fetch 重定向响应缺少 Location");
        redirects += 1;
        if (redirects > MAX_REDIRECTS) throw new Error("web.fetch 重定向次数过多");
        currentUrl = new URL(location, currentUrl);
        currentUrl.hash = "";
      }

      if (!response.ok) {
        return {
          ok: false,
          output: {
            requestedUrl: requestedUrl.toString(),
            finalUrl: currentUrl.toString(),
            title: null,
            contentType: contentTypeOf(response),
            text: "",
            truncated: false,
          },
          summary: `网页正文读取失败：HTTP ${response.status}`,
          durationMs: Date.now() - startedAt,
          evidence: { requestedUrl: requestedUrl.toString(), finalUrl: currentUrl.toString(), status: response.status, redirects },
          sideEffects: [],
        };
      }

      const contentType = contentTypeOf(response);
      if (!TEXT_CONTENT_TYPES.includes(contentType)) {
        return {
          ok: false,
          output: {
            requestedUrl: requestedUrl.toString(),
            finalUrl: currentUrl.toString(),
            title: null,
            contentType,
            text: "",
            truncated: false,
          },
          summary: `网页正文读取失败：不支持的内容类型 ${contentType || "未知"}`,
          durationMs: Date.now() - startedAt,
          evidence: { requestedUrl: requestedUrl.toString(), finalUrl: currentUrl.toString(), status: response.status, contentType, redirects },
          sideEffects: [],
        };
      }

      const raw = await readLimitedBody(response);
      const readable = contentType === "text/html" || contentType === "application/xhtml+xml"
        ? extractReadableHtml(raw.body)
        : { title: null, text: normalizeText(raw.body) };
      const charOverflow = readable.text.length > input.maxChars;
      const text = readable.text.slice(0, input.maxChars);
      const truncated = raw.overflow || charOverflow;
      return {
        ok: text.length > 0,
        output: {
          requestedUrl: requestedUrl.toString(),
          finalUrl: currentUrl.toString(),
          title: readable.title,
          contentType,
          text,
          truncated,
        },
        summary: text.length > 0
          ? `网页正文读取成功，共 ${text.length} 个字符${truncated ? "（已截断）" : ""}`
          : "网页正文未提取到可读文本",
        durationMs: Date.now() - startedAt,
        evidence: {
          requestedUrl: requestedUrl.toString(),
          finalUrl: currentUrl.toString(),
          status: response.status,
          contentType,
          redirects,
          characterCount: text.length,
          truncated,
        },
        sideEffects: [],
      };
    },
  };
}

export const webFetchTool = createWebFetchTool();
