import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AgenticAnnouncer/2.0";

const MAX_FEED_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

export function isPrivateOrReservedIp(ip) {
  if (!ip || typeof ip !== "string") return true;
  const clean = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  if (net.isIPv4(clean)) {
    const parts = clean.split(".").map((n) => Number.parseInt(n, 10));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA
    if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) {
      return true; // link-local
    }
    return false;
  }
  return true;
}

/**
 * Validates that a remote URL uses http(s) and does not point to localhost/private/metadata IPs.
 */
export async function validateSafePublicUrl(rawUrl, { resolveDns = true } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, error: "Format URL tidak valid." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Hanya protokol http:// atau https:// yang diizinkan." };
  }

  const host = (parsed.hostname || "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, error: "URL localhost/internal diblokir (anti-SSRF)." };
  }

  const bareHost = host.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost)) {
    if (isPrivateOrReservedIp(bareHost)) {
      return { ok: false, error: "Alamat IP privat/loopback diblokir (anti-SSRF)." };
    }
    return { ok: true, url: parsed.toString() };
  }

  if (resolveDns) {
    try {
      const addrs = await dns.lookup(bareHost, { all: true });
      if (!Array.isArray(addrs) || addrs.length === 0) {
        return { ok: false, error: `Domain '${bareHost}' tidak dapat di-resolve.` };
      }
      for (const a of addrs) {
        if (isPrivateOrReservedIp(a.address)) {
          return { ok: false, error: `Domain '${bareHost}' mengarah ke IP privat/lokal (diblokir anti-SSRF).` };
        }
      }
    } catch (err) {
      return { ok: false, error: `Gagal resolve DNS untuk '${bareHost}': ${err?.message || err}` };
    }
  }

  return { ok: true, url: parsed.toString() };
}

export function detectAntiBotProtection({ status = 200, headers = {}, body = "" } = {}) {
  const getHeader = (name) => {
    if (!headers) return "";
    if (typeof headers.get === "function") return String(headers.get(name) || "");
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name.toLowerCase()) return String(v || "");
    }
    return "";
  };

  const cfMitigated = getHeader("cf-mitigated").toLowerCase();
  const serverHdr = getHeader("server").toLowerCase();
  const snippet = String(body || "").slice(0, 8000);

  if (cfMitigated === "challenge") {
    return { blocked: true, provider: "Cloudflare", reason: "Header cf-mitigated: challenge" };
  }
  if (
    /challenges\.cloudflare\.com\/turnstile|cf-browser-verification|__cf_chl_opt|Checking your browser before accessing/i.test(
      snippet
    ) ||
    (/<title>\s*(Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare)/i.test(snippet) &&
      (status === 403 || status === 503 || serverHdr.includes("cloudflare")))
  ) {
    return { blocked: true, provider: "Cloudflare", reason: "Halaman tantangan anti-bot Cloudflare terdeteksi" };
  }
  if (/g-recaptcha|hcaptcha\.com|px-captcha|datadome|Please verify you are a human|Access Denied/i.test(snippet) &&
    (status === 403 || status === 429 || status === 503)) {
    return { blocked: true, provider: "Anti-Bot/WAF", reason: `HTTP ${status} dengan tantangan anti-bot/CAPTCHA` };
  }
  if (status === 403 || status === 429 || status === 503) {
    return {
      blocked: true,
      provider: serverHdr.includes("cloudflare") ? "Cloudflare" : "HTTP Firewall",
      reason: `Server menolak akses otomatis (HTTP ${status})`
    };
  }
  return { blocked: false, provider: null, reason: null };
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)));
}

function stripHtmlTags(str) {
  return decodeXmlEntities(str)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTagText(xml, tagNames) {
  const names = Array.isArray(tagNames) ? tagNames : [tagNames];
  for (const name of names) {
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i");
    const m = xml.match(re);
    if (m && m[1]) {
      return stripHtmlTags(m[1]);
    }
  }
  return "";
}

function extractAtomLink(entryXml) {
  const altMatch = entryXml.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i) ||
    entryXml.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*\/?>/i);
  if (altMatch?.[1]) return decodeXmlEntities(altMatch[1]).trim();
  const anyMatch = entryXml.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (anyMatch?.[1]) return decodeXmlEntities(anyMatch[1]).trim();
  return "";
}

function extractImageFromBlock(block) {
  const mediaMatch = block.match(/<(?:media:content|media:thumbnail|enclosure)\b[^>]*url=["']([^"']+)["'][^>]*>/i);
  if (mediaMatch?.[1] && /^https?:\/\//i.test(mediaMatch[1])) return decodeXmlEntities(mediaMatch[1]);
  const imgMatch = block.match(/<img\b[^>]*src=["'](https?:\/\/[^"']+)["']/i);
  if (imgMatch?.[1]) return decodeXmlEntities(imgMatch[1]);
  return null;
}

export function buildCanonicalItemKey({ guid = "", link = "", title = "", sourceUrl = "" }) {
  const cleanGuid = String(guid || "").trim();
  const cleanLink = String(link || "").trim();
  const cleanTitle = String(title || "").trim().toLowerCase();
  const raw = cleanGuid || cleanLink || `${sourceUrl}::${cleanTitle}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

/**
 * Parses RSS 2.0, Atom 1.0, JSON Feed, or generic HTML page into normalized items.
 */
export function parseFeedOrHtmlContent(body, { sourceUrl = "", contentType = "" } = {}) {
  const text = String(body || "").trim();
  const ct = String(contentType || "").toLowerCase();

  // 1. JSON Feed / JSON API array
  if (ct.includes("json") || text.startsWith("{") || text.startsWith("[")) {
    try {
      const json = JSON.parse(text);
      const rawItems = Array.isArray(json)
        ? json
        : Array.isArray(json.items)
        ? json.items
        : Array.isArray(json.entries)
        ? json.entries
        : Array.isArray(json.articles)
        ? json.articles
        : null;
      if (rawItems) {
        const items = rawItems
          .slice(0, 30)
          .map((it) => {
            const title = String(it.title || it.name || it.headline || "").trim();
            const link = String(it.url || it.link || it.external_url || "").trim();
            const summary = stripHtmlTags(it.summary || it.content_text || it.content_html || it.description || "").slice(0, 400);
            const publishedAt = it.date_published || it.published || it.updated || it.created_at || null;
            const imageUrl = it.image || it.banner_image || it.thumbnail || null;
            if (!title && !link) return null;
            return {
              itemKey: buildCanonicalItemKey({ guid: it.id || it.guid, link, title, sourceUrl }),
              title: title || link,
              link: link || sourceUrl,
              summary,
              publishedAt,
              imageUrl: typeof imageUrl === "string" && /^https?:\/\//i.test(imageUrl) ? imageUrl : null,
              sourceUrl
            };
          })
          .filter(Boolean);
        return { format: "json", feedTitle: json.title || sourceUrl, items };
      }
    } catch {}
  }

  // 2. RSS 2.0 / RDF
  if (/<rss\b|<channel\b|<rdf:RDF\b/i.test(text) && /<item\b/i.test(text)) {
    const channelTitle = extractTagText(text.split(/<item\b/i)[0] || "", "title") || sourceUrl;
    const itemMatches = [...text.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
    const items = itemMatches
      .slice(0, 30)
      .map((m) => {
        const block = m[1];
        const title = extractTagText(block, "title");
        const link = extractTagText(block, "link");
        const guid = extractTagText(block, "guid");
        const summary = extractTagText(block, ["description", "content:encoded", "summary"]).slice(0, 400);
        const publishedAt = extractTagText(block, ["pubDate", "dc:date", "published"]) || null;
        const imageUrl = extractImageFromBlock(block);
        if (!title && !link) return null;
        return {
          itemKey: buildCanonicalItemKey({ guid, link, title, sourceUrl }),
          title: title || link,
          link: link || sourceUrl,
          summary,
          publishedAt,
          imageUrl,
          sourceUrl
        };
      })
      .filter(Boolean);
    return { format: "rss", feedTitle: channelTitle, items };
  }

  // 3. Atom 1.0
  if (/<feed\b/i.test(text) && /<entry\b/i.test(text)) {
    const feedTitle = extractTagText(text.split(/<entry\b/i)[0] || "", "title") || sourceUrl;
    const entryMatches = [...text.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)];
    const items = entryMatches
      .slice(0, 30)
      .map((m) => {
        const block = m[1];
        const title = extractTagText(block, "title");
        const link = extractAtomLink(block) || extractTagText(block, "id");
        const guid = extractTagText(block, "id");
        const summary = extractTagText(block, ["summary", "content"]).slice(0, 400);
        const publishedAt = extractTagText(block, ["published", "updated"]) || null;
        const imageUrl = extractImageFromBlock(block);
        if (!title && !link) return null;
        return {
          itemKey: buildCanonicalItemKey({ guid, link, title, sourceUrl }),
          title: title || link,
          link: link || sourceUrl,
          summary,
          publishedAt,
          imageUrl,
          sourceUrl
        };
      })
      .filter(Boolean);
    return { format: "atom", feedTitle, items };
  }

  // 4. Generic HTML fallback: extract article/headline links or page metadata
  const pageTitle = extractTagText(text, "title") || sourceUrl;
  const ogDesc =
    (text.match(/<meta\b[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1] ||
      text.match(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1] ||
      "");
  const ogImg =
    text.match(/<meta\b[^>]*property=["']og:image["'][^>]*content=["'](https?:\/\/[^"']+)["']/i)?.[1] || null;

  const items = [];
  const seenKeys = new Set();
  const baseObj = (() => {
    try {
      return new URL(sourceUrl);
    } catch {
      return null;
    }
  })();

  // Look for headlines inside <h1>..<h3> with nested <a> or <article>
  const headlineRe = /<(?:h1|h2|h3)\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/(?:h1|h2|h3)>/gi;
  let match;
  while ((match = headlineRe.exec(text)) !== null && items.length < 20) {
    const rawHref = decodeXmlEntities(match[1]).trim();
    const title = stripHtmlTags(match[2]).trim();
    if (!title || title.length < 10) continue;
    let resolvedLink = rawHref;
    if (baseObj) {
      try {
        resolvedLink = new URL(rawHref, baseObj).toString();
      } catch {}
    }
    const itemKey = buildCanonicalItemKey({ link: resolvedLink, title, sourceUrl });
    if (seenKeys.has(itemKey)) continue;
    seenKeys.add(itemKey);
    items.push({
      itemKey,
      title: title.slice(0, 220),
      link: resolvedLink,
      summary: "",
      publishedAt: null,
      imageUrl: ogImg ? decodeXmlEntities(ogImg) : null,
      sourceUrl
    });
  }

  // Fallback to whole-page snapshot hash if no structured headlines found
  if (items.length === 0) {
    const cleanSnippet = stripHtmlTags(text).slice(0, 600);
    if (cleanSnippet.length > 0) {
      const contentHash = crypto.createHash("sha256").update(cleanSnippet).digest("hex").slice(0, 20);
      items.push({
        itemKey: `page_${contentHash}`,
        title: pageTitle.slice(0, 200),
        link: sourceUrl,
        summary: (decodeXmlEntities(ogDesc) || cleanSnippet).slice(0, 400),
        publishedAt: null,
        imageUrl: ogImg ? decodeXmlEntities(ogImg) : null,
        sourceUrl
      });
    }
  }

  return { format: "html", feedTitle: pageTitle, items };
}

/**
 * Fetches and parses an external RSS/Atom/JSON/HTML source safely (anti-SSRF + anti-bot detection).
 */
export async function fetchSourceItems(
  rawUrl,
  { fetchImpl = fetch, timeoutMs = 15000, resolveDns = true } = {}
) {
  const urlCheck = await validateSafePublicUrl(rawUrl, { resolveDns });
  if (!urlCheck.ok) {
    return {
      ok: false,
      blockedByAntiBot: false,
      error: urlCheck.error,
      items: []
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(urlCheck.url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: "application/rss+xml, application/atom+xml, application/xml, application/json, text/html;q=0.9, */*;q=0.8"
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    const buf = Buffer.from(await res.arrayBuffer());
    const sliced = buf.length > MAX_FEED_BODY_BYTES ? buf.subarray(0, MAX_FEED_BODY_BYTES) : buf;
    const bodyText = sliced.toString("utf-8");
    const contentType = typeof res.headers?.get === "function"
      ? res.headers.get("content-type") || ""
      : res.headers?.["content-type"] || "";

    const antiBot = detectAntiBotProtection({
      status: res.status,
      headers: res.headers,
      body: bodyText
    });
    if (antiBot.blocked) {
      return {
        ok: false,
        status: res.status,
        blockedByAntiBot: true,
        provider: antiBot.provider,
        error: `${antiBot.provider}: ${antiBot.reason}`,
        items: []
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        blockedByAntiBot: false,
        error: `HTTP ${res.status}`,
        items: []
      };
    }

    const parsed = parseFeedOrHtmlContent(bodyText, {
      sourceUrl: res.url || urlCheck.url,
      contentType
    });

    return {
      ok: true,
      status: res.status,
      blockedByAntiBot: false,
      url: res.url || urlCheck.url,
      format: parsed.format,
      feedTitle: parsed.feedTitle,
      itemCount: parsed.items.length,
      items: parsed.items
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      blockedByAntiBot: false,
      error: err?.name === "AbortError" ? `Timeout setelah ${Math.round(timeoutMs / 1000)} detik` : err?.message || String(err),
      items: []
    };
  }
}

/**
 * Safely downloads a remote image into `destDir` (anti-SSRF + MIME check + 10 MB limit)
 * so the runtime publisher can attach news thumbnails without needing shell curl.
 */
export async function downloadSafeRemoteImage(
  rawUrl,
  destDir,
  { fetchImpl = fetch, timeoutMs = 15000, resolveDns = true } = {}
) {
  const urlCheck = await validateSafePublicUrl(rawUrl, { resolveDns });
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(urlCheck.url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": DEFAULT_USER_AGENT },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { ok: false, error: `Gagal mengunduh gambar (HTTP ${res.status})` };
    }
    const ct = String(
      typeof res.headers?.get === "function" ? res.headers.get("content-type") : res.headers?.["content-type"] || ""
    ).toLowerCase();
    if (!ct.startsWith("image/")) {
      return { ok: false, error: `URL bukan gambar valid (content-type: ${ct || "unknown"})` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_IMAGE_DOWNLOAD_BYTES) {
      return { ok: false, error: `Ukuran gambar tidak valid (${buf.length} bytes, maks 10 MB)` };
    }

    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const ext = ct.includes("png") ? ".png" : ct.includes("webp") ? ".webp" : ".jpg";
    const fileName = `ann_img_${Date.now()}_${crypto.randomBytes(3).toString("hex")}${ext}`;
    const filePath = path.join(destDir, fileName);
    fs.writeFileSync(filePath, buf);
    return {
      ok: true,
      filePath,
      fileName,
      mimetype: ct.split(";")[0].trim(),
      sizeBytes: buf.length
    };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: err?.message || String(err) };
  }
}

export default {
  isPrivateOrReservedIp,
  validateSafePublicUrl,
  detectAntiBotProtection,
  buildCanonicalItemKey,
  parseFeedOrHtmlContent,
  fetchSourceItems,
  downloadSafeRemoteImage
};
