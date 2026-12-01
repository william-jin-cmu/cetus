/**
 * web-search.ts — a pi extension that gives a TEXT-ONLY agent a lightweight web
 * lookup capability via DeepSeek's built-in web search, with ZERO npm
 * dependencies (global `fetch`).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * cetus's only OTHER internet-capable tools are the heavyweight browser-use
 * tools (`browser_*`), which spin up a managed Chrome over CDP. For plain
 * information lookup — "what's the price of X", "who is the CEO of Y", "find
 * recent news about Z" — driving a real browser is slow, fragile, and overkill.
 * This tool gives it a cheap text path instead:
 *   - web_search(query) -> synthesized answer + ranked source URLs via DeepSeek
 *   - web_fetch(url)    -> readable page text, capped, no browser
 *
 * ---------------------------------------------------------------------------
 * AUTH
 * ---------------------------------------------------------------------------
 * Reuses `DEEPSEEK_API_KEY` (and optional `DEEPSEEK_BASE_URL`) injected at
 * spawn time from the keychain (see backend/src/secrets.rs -> load_env).
 * Changing the key respawns pi, so web_search activates immediately.
 */

import { lookup } from "node:dns/promises";
import { errMsg, textResult } from "./bridge/protocol";

// ============================================================================
// Minimal pi extension types (each .ts extension is loaded independently).
// ============================================================================

/** JSON-Schema-ish tool definition registered via ctx.registerTool. */
interface ToolDefinition {
	name: string;
	description: string;
	parameters: { type: "object"; properties: Record<string, unknown>; required?: string[] };
	// pi invokes execute() POSITIONALLY: (toolCallId, args, signal, onUpdate, execContext).
	// Keep this signature aligned with pi (see browser-use.ts for the full note).
	execute(
		toolCallId: string,
		args: any,
		signal: unknown,
		onUpdate: unknown,
		exCtx: unknown,
	): Promise<ToolTextResult>;
}

type ToolTextResult = { content: Array<{ type: "text"; text: string }> };

interface ExtensionContext {
	registerTool(def: ToolDefinition): void;
}

type Extension = (ctx: ExtensionContext) => void;

// ============================================================================
// Constants
// ============================================================================

const DEEPSEEK_DEFAULT_BASE = "https://api.deepseek.com";
const DEEPSEEK_SEARCH_MODEL = "deepseek-flash";

const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;
const EXTRACT_CAP = 6000; // web_fetch body, chars — matches browser_extract
const FETCH_BODY_CAP = 2_000_000; // raw HTML read cap before stripping (~2MB)
const SEARCH_TIMEOUT_MS = 45_000;
const FETCH_TIMEOUT_MS = 20_000;
// Some sites 403 a default fetch UA; present as a normal browser.
const BROWSER_UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// ============================================================================
// Helpers
// ============================================================================

function errStr(prefix: string, e: unknown): string {
	return `${prefix}: ${errMsg(e)}`;
}

function clamp(n: unknown, lo: number, hi: number, fallback: number): number {
	const v = typeof n === "number" && Number.isFinite(n) ? Math.round(n) : fallback;
	return Math.max(lo, Math.min(hi, v));
}

function deepseekSearchUrl(): string {
	const raw = (process.env.DEEPSEEK_BASE_URL?.trim() || DEEPSEEK_DEFAULT_BASE).replace(/\/+$/, "");
	const withoutV1 = raw.endsWith("/v1") ? raw.slice(0, -3) : raw;
	if (withoutV1.endsWith("/anthropic/v1/messages")) return withoutV1;
	if (withoutV1.endsWith("/anthropic")) return `${withoutV1}/v1/messages`;
	return `${withoutV1}/anthropic/v1/messages`;
}

// ============================================================================
// SSRF guard
// ----------------------------------------------------------------------------
// web_fetch's URL is fully model-controlled, and the model can be steered by
// injected web/page content. Without a guard, a poisoned page could get the
// agent to fetch http://169.254.169.254/… (cloud metadata) or a host on the
// user's LAN (router admin, a Tailscale peer). We block private/loopback/
// link-local/CGNAT/metadata targets, resolve bare hostnames and check every
// resolved IP, and follow redirects MANUALLY so a public URL can't 30x into an
// internal one (the classic redirect TOCTOU). Fail closed on resolve errors.
// ============================================================================

const MAX_REDIRECTS = 5;
/** Hostnames blocked regardless of how they resolve (cloud metadata aliases). */
const ALWAYS_BLOCKED_HOSTS = new Set(["metadata.google.internal", "metadata", "instance-data"]);

/** Dotted-quad → 32-bit int, or null if not a clean IPv4 literal. */
function ipv4ToInt(ip: string): number | null {
	const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!m) return null;
	let n = 0;
	for (let i = 1; i <= 4; i++) {
		const o = Number(m[i]);
		if (o > 255) return null;
		n = (n << 8) | o;
	}
	return n >>> 0;
}

/** True if an IPv4 literal falls in a range we must never fetch from. */
function isBlockedIpv4(ip: string): boolean {
	const n = ipv4ToInt(ip);
	if (n === null) return false;
	const inRange = (base: string, bits: number) => {
		const b = ipv4ToInt(base);
		if (b === null) return false;
		const shift = 32 - bits;
		return n >>> shift === b >>> shift;
	};
	return (
		inRange("0.0.0.0", 8) || // "this" network / unspecified
		inRange("10.0.0.0", 8) || // private
		inRange("100.64.0.0", 10) || // CGNAT
		inRange("127.0.0.0", 8) || // loopback
		inRange("169.254.0.0", 16) || // link-local incl. 169.254.169.254 metadata
		inRange("172.16.0.0", 12) || // private
		inRange("192.0.0.0", 24) || // IETF protocol assignments
		inRange("192.168.0.0", 16) || // private
		inRange("198.18.0.0", 15) // benchmarking
	);
}

/** True if an IPv6 literal is loopback / unspecified / link-local / ULA, or an
 * IPv4-mapped address whose embedded v4 is itself blocked. */
function isBlockedIpv6(ip: string): boolean {
	const h = ip.toLowerCase().split("%")[0]; // strip zone id
	if (h === "::1" || h === "::") return true;
	if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link-local
	if (/^f[cd]/.test(h)) return true; // fc00::/7 unique-local
	const mapped = h.match(/(?:::ffff:)(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped) return isBlockedIpv4(mapped[1]);
	return false;
}

function ipLiteralKind(host: string): "v4" | "v6" | null {
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "v4";
	if (host.includes(":")) return "v6";
	return null;
}

/** Validate that a URL is safe to fetch from the user's machine. */
async function isSafeUrl(raw: string): Promise<{ ok: true } | { ok: false; reason: string }> {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return { ok: false, reason: "invalid URL" };
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		return { ok: false, reason: `unsupported scheme '${u.protocol}'` };
	}
	const host = u.hostname.toLowerCase();
	if (ALWAYS_BLOCKED_HOSTS.has(host)) return { ok: false, reason: "cloud-metadata host blocked" };
	const kind = ipLiteralKind(host);
	if (kind === "v4") {
		return isBlockedIpv4(host) ? { ok: false, reason: `blocked IP ${host}` } : { ok: true };
	}
	if (kind === "v6") {
		return isBlockedIpv6(host) ? { ok: false, reason: `blocked IP ${host}` } : { ok: true };
	}
	// Bare hostname: resolve and reject if ANY address is in a blocked range.
	try {
		const addrs = await lookup(host, { all: true });
		for (const a of addrs) {
			const blocked = a.family === 6 ? isBlockedIpv6(a.address) : isBlockedIpv4(a.address);
			if (blocked) return { ok: false, reason: `${host} resolves to blocked ${a.address}` };
		}
	} catch {
		return { ok: false, reason: `could not resolve ${host}` }; // fail closed
	}
	return { ok: true };
}

/** Call DeepSeek's Anthropic-compatible `/v1/messages` endpoint with server-side
 *  `web_search_20250305` enabled. */
async function deepseekSearch(
	key: string,
	query: string,
	maxResults: number,
): Promise<{ answer: string; sources: Array<{ title: string; url: string }> }> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
	try {
		const res = await fetch(deepseekSearchUrl(), {
			method: "POST",
			headers: {
				"x-api-key": key,
				"anthropic-version": "2023-06-01",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: DEEPSEEK_SEARCH_MODEL,
				max_tokens: 1500,
				messages: [{ role: "user", content: query }],
				tools: [{ type: "web_search_20250305", name: "web_search" }],
			}),
			signal: ctrl.signal,
		});
		const text = await res.text();
		if (!res.ok) {
			throw new Error(`DeepSeek search HTTP ${res.status}: ${text.slice(0, 300)}`);
		}
		const data = JSON.parse(text);
		const blocks: any[] = Array.isArray(data?.content) ? data.content : [];
		const answer = blocks
			.filter((b) => b?.type === "text")
			.map((b) => String(b?.text || ""))
			.join("\n")
			.trim();
		const sources: Array<{ title: string; url: string }> = [];
		const seen = new Set<string>();
		for (const b of blocks) {
			if (b?.type !== "web_search_tool_result") continue;
			const items: any[] = Array.isArray(b?.content) ? b.content : [];
			for (const r of items) {
				const url = String(r?.url || "").trim();
				const title = String(r?.title || "").trim();
				if (!url && !title) continue;
				const dedupKey = url || title;
				if (seen.has(dedupKey)) continue;
				seen.add(dedupKey);
				sources.push({ title: title || "(untitled)", url });
				if (sources.length >= maxResults) break;
			}
			if (sources.length >= maxResults) break;
		}
		return { answer, sources };
	} finally {
		clearTimeout(timer);
	}
}

/** A few common HTML entities; enough for readable prose. */
function decodeEntities(s: string): string {
	return s
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

/** Naive HTML → readable text: drop script/style/nav chrome, strip tags. */
function htmlToText(html: string): string {
	const noScript = html
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
		.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(nav|header|footer|aside|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
	const spaced = noScript
		.replace(/<\/(p|div|li|tr|h[1-6]|section|article|br)>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	return decodeEntities(spaced)
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/\n\s*\n\s*\n+/g, "\n\n")
		.replace(/^[ \t]+|[ \t]+$/gm, "")
		.trim();
}

/** GET a URL with a browser UA and a hard timeout; return raw body (capped).
 * Validates every hop with the SSRF guard and follows redirects MANUALLY, so a
 * public URL can't 30x into a private/metadata target between check and connect. */
async function httpGet(url: string): Promise<{ body: string; contentType: string }> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
	try {
		let current = url;
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const safe = await isSafeUrl(current);
			if (safe.ok === false) throw new Error(`refused by SSRF guard — ${safe.reason}`);
			const res = await fetch(current, {
				redirect: "manual",
				headers: { "User-Agent": BROWSER_UA, Accept: "text/html,*/*" },
				signal: ctrl.signal,
			});
			if (res.status >= 300 && res.status < 400) {
				const loc = res.headers.get("location");
				if (!loc) throw new Error(`HTTP ${res.status} with no Location header`);
				current = new URL(loc, current).toString(); // resolve relative redirects
				continue;
			}
			const contentType = res.headers.get("content-type") || "";
			if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
			const raw = await res.text();
			return { body: raw.slice(0, FETCH_BODY_CAP), contentType };
		}
		throw new Error(`too many redirects (> ${MAX_REDIRECTS})`);
	} finally {
		clearTimeout(timer);
	}
}

// ============================================================================
// Extension entry point — register web_search + web_fetch.
// ============================================================================

const ext: Extension = (ctx: ExtensionContext) => {
	const deepseekKey = process.env.DEEPSEEK_API_KEY?.trim();
	const NO_KEY =
		"web_search needs a DeepSeek API key. Add one in cetus Settings → Models; " +
		"the agent restarts and web search activates automatically.";

	// --------------------------------------------------------------- search
	ctx.registerTool({
		name: "web_search",
		description:
			"Search the web and get a synthesized answer plus ranked source URLs. " +
			"Use this for ANY information lookup — current facts, prices, news, " +
			"who/what/when questions, research — INSTEAD of opening a browser. " +
			"Fast, text-only, no page interaction.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "The search query." },
				count: {
					type: "number",
					description: `How many source URLs to include (1-${MAX_COUNT}, default ${DEFAULT_COUNT}).`,
				},
			},
			required: ["query"],
		},
		async execute(_toolCallId, args: { query?: string; count?: number }): Promise<ToolTextResult> {
			const run = async (): Promise<string> => {
				if (!deepseekKey) return NO_KEY;
				const query = (args?.query ?? "").trim();
				if (!query) return "web_search error: 'query' is required.";
				const count = clamp(args?.count, 1, MAX_COUNT, DEFAULT_COUNT);
				try {
					const { answer, sources } = await deepseekSearch(deepseekKey, query, count);
					if (!answer && sources.length === 0) return `No results for "${query}".`;

					const parts: string[] = [];
					if (answer) parts.push(`Answer: ${answer}`);
					if (sources.length > 0) {
						if (parts.length > 0) parts.push("");
						parts.push(`Sources for "${query}":`);
						sources.forEach((s, i) => {
							parts.push(`\n[${i + 1}] ${s.title}${s.url ? `\n${s.url}` : ""}`);
						});
					}
					return parts.join("\n");
				} catch (e) {
					return errStr("web_search failed", e);
				}
			};
			return textResult(await run());
		},
	} as ToolDefinition);

	// ---------------------------------------------------------------- fetch
	ctx.registerTool({
		name: "web_fetch",
		description:
			"Fetch a single web page and return its main text content (capped to " +
			`~${EXTRACT_CAP} characters). No API key required. Use this to READ an ` +
			"article or a specific URL's content without opening a browser. For pages " +
			"that need interaction (clicking, forms, login, multi-step flows), use the " +
			"browser_* tools instead.",
		parameters: {
			type: "object",
			properties: {
				url: { type: "string", description: "Absolute URL of the page to read." },
			},
			required: ["url"],
		},
		async execute(_toolCallId, args: { url?: string }): Promise<ToolTextResult> {
			const run = async (): Promise<string> => {
				const url = (args?.url ?? "").trim();
				if (!url) return "web_fetch error: 'url' is required.";

				try {
					const { body, contentType } = await httpGet(url);
					const text = /html/i.test(contentType) ? htmlToText(body) : body.trim();
					if (!text) return `web_fetch: page at ${url} had no readable text content.`;
					return `Fetched ${url}:\n\n${text.slice(0, EXTRACT_CAP)}`;
				} catch (e) {
					return `web_fetch: could not read ${url} — ${errMsg(e)}.`;
				}
			};
			return textResult(await run());
		},
	} as ToolDefinition);
};

export default ext;
