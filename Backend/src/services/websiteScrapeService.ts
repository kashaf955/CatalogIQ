// cheerio 1.x has no default export; a default import is undefined at runtime.
import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";

// What $(selector) returns.
type Selection = ReturnType<CheerioAPI>;
import { assertPublicUrl, safeFetch } from "../utils/safeFetch";
import { text, normalize } from "../utils/productCodes";
import { throwIfAborted, createAbortedError } from "../utils/ingestJobs";
import { isSearchResultUrl, isSearchResultName } from "../utils/productMatchability";
import { HttpError, IngestAbortedError } from "../utils/httpError";
import { field, fieldText, isObject, type JsonObject } from "../utils/json";
import { logError } from "../utils/logger";
import type { ProductInput } from "../types/domain";
import {
  getCredits,
  isOlostepConfigured,
  mapSiteUrls,
  scrapeHtmlPages,
  scrapeUrl,
} from "./olostepService";

const DELAY_MS = 400;
const FETCH_TIMEOUT_MS = 15000;
const MAX_SITEMAPS = 20;
const MAX_SITEMAP_URLS = 8000;
const MAX_LISTING_PAGES = 60;
const MAX_PRODUCT_PAGES = 1500;
const BATCH_SIZE = 25;
// Credits kept back so a crawl never spends the account down to zero.
const CREDIT_RESERVE = 5;

const SKIP_PATH =
  /\/(checkout|cart|customer|account|wishlist|catalogsearch|search|contact|blog|privacy|login|register|admin|rest\/|graphql)(\/|\?|$)/i;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortedError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortedError());
    };
    signal?.addEventListener("abort", onAbort);
  });

const toNumber = (value: unknown) => {
  if (value === null || value === undefined || value === "") return undefined;
  const number = Number(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(number) ? number : undefined;
};

const assertHttpUrl = (value: unknown) => {
  let parsed: URL;
  try {
    parsed = new URL(String(value));
  } catch {
    const error = new HttpError("Competitor website URL is invalid", 400);
    throw error;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    const error = new HttpError("Competitor website must be http or https", 400);
    throw error;
  }
  return parsed;
};

const toAbsolute = (baseUrl: string, href: unknown) => {
  try {
    return new URL(String(href ?? ""), baseUrl).toString();
  } catch {
    return "";
  }
};

const sameHost = (base: string, href: string) => {
  try {
    return new URL(href, base).hostname === new URL(base).hostname;
  } catch {
    return false;
  }
};

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return "/";
  }
};

const fetchDirectPage = async (url: string, signal?: AbortSignal) => {
  throwIfAborted(signal);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await safeFetch(url, {
      signal: controller.signal,
      publicHeaders: {
        Accept: "text/html,application/xhtml+xml,application/xml,text/xml",
        "User-Agent": "CatalogIQ/1.0 (catalog ingest)",
      },
    });
    throwIfAborted(signal);
    if (!response.ok) return { html: "", finalUrl: url };
    const type = String(response.headers.get("content-type") || "");
    if (
      type &&
      !type.includes("html") &&
      !type.includes("xml") &&
      !type.includes("text")
    ) {
      return { html: "", finalUrl: response.url || url };
    }
    return {
      html: await response.text(),
      finalUrl: response.url || url,
    };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof IngestAbortedError) throw error;
    return { html: "", finalUrl: url };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
};

const isChallengePage = (html: string) =>
  /just a moment/i.test(html) && /cloudflare|cf-browser-verification|challenge-platform/i.test(html);

const fetchOlostepPage = async (url: string, signal?: AbortSignal) => {
  const scraped = await scrapeUrl(url, signal);
  throwIfAborted(signal);
  // Only HTML: callers parse it with cheerio, which cannot read markdown.
  const html = scraped.html || "";
  if (!html || isChallengePage(html)) return { html: "", finalUrl: scraped.url || url };
  return { html, finalUrl: scraped.url || url };
};

const fetchPage = async (url: string, signal?: AbortSignal) => {
  throwIfAborted(signal);
  try {
    const scraped = await fetchOlostepPage(url, signal);
    if (scraped.html) return scraped;
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof IngestAbortedError) throw error;
    logError("olostep.scrape", error, { url });
  }

  // Direct fetch is a fallback for robots.txt and sitemaps when Olostep misses.
  if (/robots\.txt($|\?)/i.test(url) || isSitemapUrl(url)) {
    const direct = await fetchDirectPage(url, signal);
    if (direct.html && !isChallengePage(direct.html)) return direct;
  }
  return { html: "", finalUrl: url };
};

const decodeXml = (value: unknown) =>
  text(value)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

const locTags = (xml: string) =>
  [...String(xml).matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)].map((match) =>
    decodeXml(match[1])
  );

const sitemapUrlEntries = (xml: string) =>
  [...String(xml).matchAll(/<url>([\s\S]*?)<\/url>/gi)].map((match) => {
    const block = match[1];
    return {
      loc: decodeXml((block.match(/<loc>\s*([^<]+)/i) || [])[1]),
      priority: Number((block.match(/<priority>\s*([^<]+)/i) || [])[1]) || 0,
      images: (block.match(/<image:image>/gi) || []).length,
    };
  });

const isLikelyProductSitemapEntry = (entry: ReturnType<typeof sitemapUrlEntries>[number]) =>
  Boolean(entry?.loc) && (entry.images > 0 || entry.priority >= 1);

const parseRobots = (body: string) => {
  const lines = String(body || "").split(/\r?\n/);
  let applies = false;
  const disallows: string[] = [];
  const sitemaps: string[] = [];
  for (const raw of lines) {
    const line = raw.split("#")[0].trim();
    if (!line) continue;
    const [key, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    const field = String(key || "").toLowerCase();
    if (field === "sitemap" && value) {
      sitemaps.push(value);
    } else if (field === "user-agent") {
      applies = value === "*" || /catalogiq/i.test(value);
    } else if (applies && field === "disallow" && value) {
      disallows.push(value);
    }
  }
  const allowed = (url: string) => {
    const path = pathOf(url);
    return !disallows.some(
      (rule) => rule !== "" && (rule === "/" || path.startsWith(rule))
    );
  };
  return { allowed, sitemaps };
};

// Whether robots.txt lets us fetch a URL.
type RobotsCheck = (url: string) => boolean;

const loadRobots = async (origin: string, signal?: AbortSignal) => {
  const { html } = await fetchPage(`${origin}/robots.txt`, signal);
  if (!html) return { allowed: (() => true) as RobotsCheck, sitemaps: [] as string[] };
  return parseRobots(html);
};

const isSkippedUrl = (url: string) =>
  !url ||
  isSearchResultUrl(url) ||
  SKIP_PATH.test(pathOf(url)) ||
  /^(mailto:|tel:|javascript:)/i.test(url);

const isSitemapUrl = (url: string) =>
  /\.xml($|\?)/i.test(url) || /sitemap/i.test(url) || /xmlsitemap\.php/i.test(url);

// Files that are never product pages (scraping them would only spend credits).
const ASSET_PATH = /\.(jpe?g|png|gif|webp|svg|ico|pdf|zip|css|js|json|txt|mp4|webm)$/i;

// Tracking parameters search engines and ads add (Olostep's map returns URLs
// with Google's srsltid). Without removing them one page appears many times.
const TRACKING_PARAM = /^(srsltid|utm_[a-z]+|gclid|gbraid|wbraid|fbclid|msclkid|mc_cid|mc_eid|_ga|_gl)$/i;

const cleanUrl = (url: string) => {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return "";
  }
};

// JSON-LD blocks (schema.org data) embedded in the page; the shape varies by site.
const jsonLdNodes = ($: CheerioAPI) => {
  const nodes: JsonObject[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text();
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        const graph = field(item, "@graph");
        if (Array.isArray(graph)) nodes.push(...graph.filter(isObject));
        else if (isObject(item)) nodes.push(item);
      }
    } catch {
      // ignore invalid JSON-LD
    }
  });
  return nodes;
};

const typeOf = (node: unknown) => {
  const value = field(node, "@type");
  return (Array.isArray(value) ? value : [value]).map((item) =>
    String(item || "").toLowerCase()
  );
};

const offerOf = (node: unknown): unknown => {
  const offers = field(node, "offers");
  if (Array.isArray(offers)) return offers[0] || {};
  return offers || {};
};

const DESCRIPTION_SELECTORS = [
  ".product.attribute.description .value",
  ".product.attribute.description",
  "[itemprop='description']",
  "#description .value",
  "#description",
  ".product.info.detailed .product.attribute.description",
  ".product.data.items .description .value",
  ".product-description",
  ".product-single__description",
  ".product__description",
  "#tab-description",
  ".woocommerce-Tabs-panel--description",
  ".woocommerce-product-details__short-description",
  ".product.attribute.overview .value",
];

const innerHtml = (node: Selection) => {
  if (!node || !node.length) return "";
  const clone = node.first().clone();
  clone.find("script, style, noscript, iframe").remove();
  return (clone.html() || clone.text() || "").trim();
};

const plainLength = (value: unknown) =>
  String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;

const extractDescription = ($: CheerioAPI, productNode: JsonObject | undefined) => {
  const candidates = [
    text(field(productNode, "description")),
    ...DESCRIPTION_SELECTORS.map((selector) => innerHtml($(selector))),
    text($('meta[property="og:description"]').attr("content")),
    text($('meta[name="description"]').attr("content")),
  ].filter(Boolean);

  let best = "";
  for (const candidate of candidates) {
    if (plainLength(candidate) > plainLength(best)) best = candidate;
  }
  return best;
};

const isCategoryPage = ($: CheerioAPI) => {
  const bodyClass = $("body").attr("class") || "";
  const ogType = text($('meta[property="og:type"]').attr("content")).toLowerCase();
  if (/\bcatalog-category-view\b/.test(bodyClass)) return true;
  if (/pageType--category/i.test(bodyClass)) return true;
  if (ogType === "product.group") return true;
  if (/\bpage-products\b/.test(bodyClass) && !/\bcatalog-product-view\b/.test(bodyClass)) {
    return true;
  }
  return false;
};

const isProductPage = ($: CheerioAPI) => {
  const bodyClass = $("body").attr("class") || "";
  const ogType = text($('meta[property="og:type"]').attr("content")).toLowerCase();
  if (/\bcatalog-product-view\b/.test(bodyClass)) return true;
  if (/pageType--product/i.test(bodyClass)) return true;
  if (ogType === "product" || ogType === "product.item") return true;
  return (
    $("#product_addtocart_form").length > 0 &&
    $(".product-info-main").length > 0
  );
};

const scoped = ($: CheerioAPI) => {
  const root = $(".product-info-main, #product_addtocart_form").first();
  return root.length ? root : $("body");
};

const extractSku = ($: CheerioAPI, productNode: JsonObject | undefined) => {
  if (text(field(productNode, "sku"))) return text(field(productNode, "sku"));
  const $root = scoped($);
  return (
    text($root.find('[itemprop="sku"]').first().attr("content")) ||
    text($root.find('[itemprop="sku"]').first().text()) ||
    text($root.find(".product.attribute.sku .value").first().text()) ||
    text($root.find("[data-product-sku]").first().attr("data-product-sku")) ||
    text($root.find("[data-product-sku]").first().text()) ||
    text($(".productView-info-value").first().text())
  );
};

const extractProduct = (html: string, pageUrl: string): ProductInput | null => {
  const $ = cheerio.load(html);
  if (isCategoryPage($) || !isProductPage($)) return null;

  const productNode = jsonLdNodes($).find((node) => {
    const types = typeOf(node);
    return types.includes("product") && !types.includes("itemlist");
  });
  const offer = offerOf(productNode);
  const $root = scoped($);
  const name =
    text(field(productNode, "name")) ||
    text($root.find("h1.page-title, h1.product-title, h1").first().text()) ||
    text($('meta[property="og:title"]').attr("content"));
  if (!name || isSearchResultName(name) || isSearchResultUrl(pageUrl)) {
    return null;
  }

  const sku = extractSku($, productNode);
  if (!sku) return null;

  const images: string[] = [];
  const image = field(productNode, "image");
  if (typeof image === "string") images.push(image);
  else if (Array.isArray(image)) {
    for (const item of image) {
      if (typeof item === "string") images.push(item);
      else if (fieldText(item, "url")) images.push(fieldText(item, "url"));
    }
  }
  const ogImage = text($('meta[property="og:image"]').attr("content"));
  if (ogImage && !images.includes(ogImage)) images.push(ogImage);

  return {
    sku,
    mpn: text(field(productNode, "mpn")),
    gtin: text(
      field(productNode, "gtin") ||
        field(productNode, "gtin13") ||
        field(productNode, "gtin12") ||
        $root.find('[itemprop="gtin13"], [itemprop="gtin"]').first().text()
    ),
    name,
    brand: text(field(field(productNode, "brand"), "name")) || text(field(productNode, "brand")),
    description: extractDescription($, productNode),
    price: toNumber(
      field(offer, "price") ||
        field(offer, "lowPrice") ||
        field(productNode, "price") ||
        $root.find('[itemprop="price"]').first().attr("content") ||
        $root
          .find(".product-info-price .price, .price-wrapper .price")
          .first()
          .text() ||
        $("[data-product-price-without-tax]").first().text()
    ),
    currency:
      text(field(offer, "priceCurrency")) ||
      text($root.find('[itemprop="priceCurrency"]').first().attr("content")) ||
      "USD",
    images,
    category: text(field(productNode, "category")),
    availability: text(field(offer, "availability")).replace(/^.*\//, ""),
    status: "active",
    sourceUrl: pageUrl,
    attributes: {},
  };
};

const findProductLinks = (html: string, pageUrl: string, origin: string) => {
  const $ = cheerio.load(html);
  const links = new Set<string>();

  for (const node of jsonLdNodes($)) {
    if (!typeOf(node).includes("itemlist")) continue;
    const elements = field(node, "itemListElement");
    for (const item of Array.isArray(elements) ? elements : []) {
      const href = field(item, "url") || field(field(item, "item"), "url");
      const absolute = toAbsolute(pageUrl, href);
      if (absolute && sameHost(origin, absolute) && !isSkippedUrl(absolute)) {
        links.add(absolute.split("#")[0]);
      }
    }
  }

  $(
    "a.product-item-link, a.product-item-photo, article.card a, .card-title a, .card-figure a, .card-figure__link, [data-product-id] a"
  ).each((_, el) => {
    const absolute = toAbsolute(pageUrl, $(el).attr("href"));
    if (absolute && sameHost(origin, absolute) && !isSkippedUrl(absolute)) {
      links.add(absolute.split("#")[0]);
    }
  });

  $("a[href]").each((_, el) => {
    const absolute = toAbsolute(pageUrl, $(el).attr("href"));
    if (!absolute || !sameHost(origin, absolute) || isSkippedUrl(absolute)) {
      return;
    }
    if (
      /\/(product|products|p|dp|catalog\/product)\b/i.test(absolute) ||
      /[?&](?:product_id|id_product)=/i.test(absolute)
    ) {
      links.add(absolute.split("#")[0]);
    }
  });

  return [...links];
};

const findListingLinks = (html: string, pageUrl: string, origin: string) => {
  const $ = cheerio.load(html);
  const links = new Set<string>();
  $(
    "a.action.next, a[rel='next'], link[rel='next'], .pages a, a.level-top, .navigation a, nav.navigation a, .categories a, .navPages a, .navPages-action, .pagination a, a.pagination-link, .papaSupermarket-subcategories-grid a"
  ).each((_, el) => {
    const absolute = toAbsolute(pageUrl, $(el).attr("href"));
    if (
      absolute &&
      sameHost(origin, absolute) &&
      !isSkippedUrl(absolute) &&
      !$(el).is("a.product-item-link, a.product-item-photo")
    ) {
      links.add(absolute.split("#")[0]);
    }
  });
  return [...links];
};

const collectSitemapUrls = async (
  origin: string,
  allowed: RobotsCheck,
  signal: AbortSignal | undefined,
  robotsSitemaps: string[] = []
) => {
  const seeds = [
    ...robotsSitemaps,
    `${origin}/xmlsitemap.php`,
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
    `${origin}/media/sitemap/sitemap.xml`,
    `${origin}/pub/media/sitemap/sitemap.xml`,
  ];
  const queue = [...seeds];
  const seen = new Set<string>();
  const urls = new Set<string>();
  let sitemaps = 0;

  while (queue.length && sitemaps < MAX_SITEMAPS && urls.size < MAX_SITEMAP_URLS) {
    throwIfAborted(signal);
    const sitemapUrl = queue.shift();
    if (sitemapUrl === undefined) break;
    if (seen.has(sitemapUrl) || !allowed(sitemapUrl)) continue;
    seen.add(sitemapUrl);
    sitemaps += 1;

    const { html } = await fetchPage(sitemapUrl, signal);
    if (!html) continue;

    const indexLocs = locTags(html).filter(
      (loc) => sameHost(origin, loc) && allowed(loc) && isSitemapUrl(loc)
    );
    if (indexLocs.length > 0 && /<sitemapindex/i.test(html)) {
      const productMaps = indexLocs.filter((loc) => /product/i.test(loc));
      for (const child of productMaps.length ? productMaps : indexLocs) {
        if (!seen.has(child)) queue.push(child);
      }
      await sleep(DELAY_MS, signal);
      continue;
    }

    const entries = sitemapUrlEntries(html).filter(
      (entry) =>
        entry.loc &&
        sameHost(origin, entry.loc) &&
        allowed(entry.loc) &&
        !isSitemapUrl(entry.loc) &&
        !isSkippedUrl(entry.loc)
    );
    const productSitemap = /product/i.test(sitemapUrl);
    const productEntries = entries.filter(isLikelyProductSitemapEntry);
    const chosen = productSitemap || !productEntries.length ? entries : productEntries;

    for (const entry of chosen) {
      urls.add(entry.loc.split("#")[0]);
      if (urls.size >= MAX_SITEMAP_URLS) break;
    }

    await sleep(DELAY_MS, signal);
  }

  return [...urls];
};

const collectListingUrls = async (
  origin: string,
  startUrl: string,
  allowed: RobotsCheck,
  signal: AbortSignal | undefined,
  limit: number
) => {
  const queue = [startUrl, `${origin}/`];
  const seenListings = new Set<string>();
  const productUrls = new Set<string>();
  let pages = 0;

  while (queue.length && pages < limit) {
    throwIfAborted(signal);
    const pageUrl = queue.shift();
    if (pageUrl === undefined) break;
    const key = pageUrl.split("#")[0];
    if (seenListings.has(key) || !allowed(key) || isSkippedUrl(key)) continue;
    seenListings.add(key);
    pages += 1;

    const { html, finalUrl } = await fetchPage(pageUrl, signal);
    if (!html) {
      await sleep(DELAY_MS, signal);
      continue;
    }

    for (const link of findProductLinks(html, finalUrl, origin)) {
      if (allowed(link)) productUrls.add(link);
    }
    for (const link of findListingLinks(html, finalUrl, origin)) {
      if (!seenListings.has(link) && allowed(link) && !isSkippedUrl(link)) {
        queue.push(link);
      }
    }

    await sleep(DELAY_MS, signal);
  }

  return [...productUrls];
};

interface WebsiteFetchOptions {
  url?: string;
  signal?: AbortSignal;
  // Called every BATCH_SIZE products so they are saved while the crawl runs.
  onBatch?: (batch: ProductInput[], all: ProductInput[]) => Promise<unknown>;
}

const fetchWebsiteProducts = async ({
  url,
  signal,
  onBatch,
}: WebsiteFetchOptions = {}) => {
  if (!isOlostepConfigured()) {
    throw new HttpError(
      "Olostep is not set up yet: add OLOSTEP_API_KEY to the server .env.",
      503
    );
  }

  const parsed = assertHttpUrl(url);
  await assertPublicUrl(parsed.toString());
  const origin = parsed.origin;
  const startUrl = parsed.toString();
  const { allowed, sitemaps } = await loadRobots(origin, signal);
  const products: ProductInput[] = [];
  const seenSku = new Set<string>();
  let batch: ProductInput[] = [];

  const flush = async (force = false) => {
    if (!onBatch || batch.length === 0) return;
    if (!force && batch.length < BATCH_SIZE) return;
    const chunk = batch;
    batch = [];
    await onBatch(chunk, products);
  };

  const addProduct = async (product: ProductInput) => {
    const key = normalize(product.sku);
    if (!key || seenSku.has(key)) return;
    seenSku.add(key);
    products.push(product);
    batch.push(product);
    await flush(false);
  };

  try {
    throwIfAborted(signal, products);

    // 1. Find the site's pages. Olostep's map returns every known URL in one
    //    call; the sitemap + listing crawl (one scrape per page) is the fallback.
    let candidates: string[] = [];
    let via = "map";
    try {
      candidates = await mapSiteUrls(startUrl, signal);
    } catch (error) {
      throwIfAborted(signal, products);
      logError("olostep.map", error, { origin });
    }
    if (candidates.length === 0) {
      via = "sitemap";
      const sitemapUrls = await collectSitemapUrls(origin, allowed, signal, sitemaps);
      const listingLimit = sitemapUrls.length >= 200 ? 15 : MAX_LISTING_PAGES;
      const listingUrls = await collectListingUrls(
        origin,
        startUrl,
        allowed,
        signal,
        listingLimit
      );
      candidates = [...listingUrls, ...sitemapUrls];
    }

    // 2. Every scraped page costs a credit, so never ask for more pages than
    //    the account can pay for (a batch would otherwise fail part-way with 402).
    const credits = await getCredits(signal);
    let pageLimit = MAX_PRODUCT_PAGES;
    if (credits !== null) {
      if (credits <= CREDIT_RESERVE) {
        throw new HttpError(
          `Olostep has ${credits} credits left; add credits to scrape competitor pages.`,
          402
        );
      }
      pageLimit = Math.min(pageLimit, credits - CREDIT_RESERVE);
    }

    const productUrls: string[] = [];
    const seenUrl = new Set<string>();
    let eligible = 0;
    for (const href of candidates) {
      const key = cleanUrl(href);
      if (
        !key ||
        seenUrl.has(key) ||
        !sameHost(origin, key) ||
        isSkippedUrl(key) ||
        isSitemapUrl(key) ||
        ASSET_PATH.test(pathOf(key)) ||
        !allowed(key)
      ) {
        continue;
      }
      seenUrl.add(key);
      eligible += 1;
      if (productUrls.length < pageLimit) productUrls.push(key);
    }

    console.log(
      `[scrape] origin=${origin} via=${via} found=${candidates.length} eligible=${eligible} fetch=${productUrls.length} credits=${credits ?? "unknown"}`
    );
    if (productUrls.length < eligible) {
      console.log(
        `[scrape] ${eligible - productUrls.length} pages left out (limit ${pageLimit}: max ${MAX_PRODUCT_PAGES}, credits ${credits ?? "unknown"})`
      );
    }

    try {
      await scrapeHtmlPages(productUrls, signal, async ({ html, url: pageUrl }) => {
        throwIfAborted(signal, products);
        const product = extractProduct(html, pageUrl);
        if (product) await addProduct(product);
      });
    } catch (error) {
      throwIfAborted(signal, products);
      throw error;
    }

    await flush(true);
  } catch (error) {
    if (error instanceof IngestAbortedError) {
      try {
        await flush(true);
      } catch {
        // keep abort path even if a late upsert fails
      }
      error.products = products;
    }
    throw error;
  }

  return products;
};

export {
  fetchWebsiteProducts,
  // Exported for tests.
  cleanUrl,
};
