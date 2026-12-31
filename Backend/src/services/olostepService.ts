import { Agent, fetch } from "undici";
import { OLOSTEP_API_KEY } from "../config/env";
import { HttpError } from "../utils/httpError";
import { field, fieldText, isObject } from "../utils/json";

// Documented base is https://api.olostep.com; paths live under /v1.
const OLOSTEP_BASE = "https://api.olostep.com/v1";
const SCRAPE_TIMEOUT_MS = 180_000;
// New Olostep accounts accept at most 100 URLs in one batch.
const BATCH_ITEM_LIMIT = 100;
const BATCH_POLL_MS = 10_000;
const BATCH_TIMEOUT_MS = 30 * 60 * 1000;
const RETRIEVE_ATTEMPTS = 4;
const RETRIEVE_CONCURRENCY = 4;
const MAX_ITEM_PAGES = 1000;
const CONNECT_TIMEOUT_MS = 30_000;
const REQUEST_RETRIES = 4;
// A map "can take up to 120 seconds for complex websites" (docs), so wait
// longer than that for response headers.
const dispatcher = new Agent({
  connect: { timeout: CONNECT_TIMEOUT_MS },
  headersTimeout: 150_000,
  bodyTimeout: 180_000,
});
const MAP_MAX_PAGES = 10;
const MAP_MAX_URLS = 50_000;

const isOlostepConfigured = () => Boolean(OLOSTEP_API_KEY);

const authHeaders = () => ({
  Authorization: `Bearer ${OLOSTEP_API_KEY}`,
  Accept: "application/json",
  "Content-Type": "application/json",
});

const olostepError = (payload: unknown, status: number) => {
  const detail =
    fieldText(payload, "detail") ||
    fieldText(payload, "title") ||
    fieldText(payload, "message") ||
    `Olostep request failed (${status})`;
  return new HttpError(detail, status >= 400 && status < 600 ? status : 502);
};

const parseJsonContent = (value: unknown): unknown => {
  if (typeof value !== "string" || value === "") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const fetchHostedText = async (url: string, signal?: AbortSignal) => {
  if (!url) return "";
  const response = await fetch(url, { signal });
  if (!response.ok) return "";
  return response.text();
};

interface ScrapeContent {
  html: string;
  markdown: string;
  jsonContent: unknown;
}

const contentFromResult = async (
  result: unknown,
  signal?: AbortSignal
): Promise<ScrapeContent> => {
  const sizeExceeded = field(result, "size_exceeded") === true;
  let html = fieldText(result, "html_content");
  let markdown = fieldText(result, "markdown_content");
  let jsonContent = parseJsonContent(field(result, "json_content"));

  // Oversized payloads are omitted; the hosted URLs hold the real content.
  if (sizeExceeded || !html) {
    const hostedHtml = await fetchHostedText(fieldText(result, "html_hosted_url"), signal);
    if (hostedHtml) html = hostedHtml;
  }
  if (sizeExceeded || !markdown) {
    const hostedMarkdown = await fetchHostedText(
      fieldText(result, "markdown_hosted_url"),
      signal
    );
    if (hostedMarkdown) markdown = hostedMarkdown;
  }
  if (sizeExceeded || jsonContent == null || jsonContent === "") {
    const hostedJson = await fetchHostedText(fieldText(result, "json_hosted_url"), signal);
    if (hostedJson) jsonContent = parseJsonContent(hostedJson);
  }

  return { html, markdown, jsonContent };
};

const isRetryableStatus = (status: number) =>
  status === 429 || status === 502 || status === 503 || status === 504;

const isRetryableError = (error: unknown) => {
  if (error instanceof HttpError) return isRetryableStatus(error.status);
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  const cause = error.cause instanceof Error ? error.cause.message : "";
  return /fetch failed|Connect Timeout|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|socket/i.test(
    `${error.message} ${cause}`
  );
};

const olostepFetch = async (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => {
  let lastError: unknown;
  for (let attempt = 0; attempt < REQUEST_RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, { ...init, dispatcher });
      if (isRetryableStatus(response.status) && attempt < REQUEST_RETRIES - 1) {
        console.log(`[olostep] retry ${attempt + 1} status=${response.status}`);
        await sleep(1000 * (attempt + 1), init.signal);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (init.signal?.aborted || !isRetryableError(error) || attempt === REQUEST_RETRIES - 1) {
        throw error;
      }
      console.log(`[olostep] retry ${attempt + 1} network error`);
      await sleep(1000 * (attempt + 1), init.signal);
    }
  }
  throw lastError;
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const retrieveContent = async (
  retrieveId: string,
  signal?: AbortSignal,
  formats: string[] = ["html", "markdown", "json"]
): Promise<ScrapeContent> => {
  const params = new URLSearchParams({ retrieve_id: retrieveId });
  for (const format of formats) params.append("formats", format);

  const response = await olostepFetch(`${OLOSTEP_BASE}/retrieve?${params}`, {
    headers: {
      Authorization: `Bearer ${OLOSTEP_API_KEY}`,
      Accept: "application/json",
    },
    signal,
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw olostepError(payload, response.status);
  return contentFromResult(payload, signal);
};

const withTimeout = async <T>(
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>
) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SCRAPE_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
};

interface ScrapePageResult extends ScrapeContent {
  id: string;
  retrieveId: string;
  url: string;
}

// POST /v1/scrapes is synchronous: the page content comes back on this call.
const scrapeUrl = async (
  url: string,
  signal?: AbortSignal
): Promise<ScrapePageResult> => {
  if (!OLOSTEP_API_KEY) {
    throw new HttpError("Olostep is not configured", 503);
  }

  return withTimeout(signal, async (timeoutSignal) => {
    const response = await olostepFetch(`${OLOSTEP_BASE}/scrapes`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        url_to_scrape: url,
        formats: ["html", "markdown"],
      }),
      signal: timeoutSignal,
    });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) throw olostepError(payload, response.status);

    let content = await contentFromResult(field(payload, "result"), timeoutSignal);
    const retrieveId = fieldText(payload, "retrieve_id");
    if (!content.html && retrieveId) {
      content = await retrieveContent(retrieveId, timeoutSignal);
    }

    return {
      id: fieldText(payload, "id"),
      retrieveId,
      url:
        fieldText(payload, "url_to_scrape") ||
        fieldText(payload, "url") ||
        url,
      ...content,
    };
  });
};

const getScrape = async (scrapeId: string, signal?: AbortSignal) => {
  if (!OLOSTEP_API_KEY) {
    throw new HttpError("Olostep is not configured", 503);
  }
  if (!scrapeId) throw new HttpError("Scrape id is required", 400);

  return withTimeout(signal, async (timeoutSignal) => {
    const response = await olostepFetch(
      `${OLOSTEP_BASE}/scrapes/${encodeURIComponent(scrapeId)}`,
      {
        headers: {
          Authorization: `Bearer ${OLOSTEP_API_KEY}`,
          Accept: "application/json",
        },
        signal: timeoutSignal,
      }
    );
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) throw olostepError(payload, response.status);

    let content = await contentFromResult(field(payload, "result"), timeoutSignal);
    const retrieveId = fieldText(payload, "retrieve_id");
    if (!content.html && retrieveId) {
      content = await retrieveContent(retrieveId, timeoutSignal);
    }

    return {
      id: fieldText(payload, "id") || scrapeId,
      retrieveId,
      url: fieldText(payload, "url_to_scrape") || fieldText(payload, "url"),
      ...content,
      raw: isObject(payload) ? payload : null,
    };
  });
};

const olostepGet = async (path: string, signal?: AbortSignal) => {
  const response = await olostepFetch(`${OLOSTEP_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${OLOSTEP_API_KEY}`,
      Accept: "application/json",
    },
    signal,
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw olostepError(payload, response.status);
  return payload;
};

const createBatch = async (urls: string[], signal?: AbortSignal) => {
  if (!OLOSTEP_API_KEY) {
    throw new HttpError("Olostep is not configured", 503);
  }
  const response = await olostepFetch(`${OLOSTEP_BASE}/batches`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      items: urls.map((url, index) => ({
        custom_id: `item-${index}`,
        url,
      })),
      metadata: { project: "catalogiq", source: "competitor" },
    }),
    signal,
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw olostepError(payload, response.status);
  const id = fieldText(payload, "id");
  if (!id) throw new HttpError("Olostep batch did not return an id", 502);
  return { id, status: fieldText(payload, "status") };
};

const waitForBatch = async (batchId: string, signal?: AbortSignal) => {
  const deadline = Date.now() + BATCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
    try {
      const payload = await olostepGet(
        `/batches/${encodeURIComponent(batchId)}`,
        signal
      );
      const status = fieldText(payload, "status");
      if (status === "completed") return payload;
      if (status === "failed") {
        throw new HttpError(`Olostep batch ${batchId} failed`, 502);
      }
    } catch (error) {
      if (signal?.aborted || !isRetryableError(error)) throw error;
      console.log(`[olostep] batch=${batchId} poll failed, retrying`);
    }
    await sleep(BATCH_POLL_MS, signal);
  }
  throw new HttpError(`Olostep batch ${batchId} did not finish in time`, 504);
};

interface BatchItem {
  customId: string;
  retrieveId: string;
  url: string;
}

const listBatchItems = async (
  batchId: string,
  status: "completed" | "failed",
  signal?: AbortSignal
) => {
  const items: BatchItem[] = [];
  let cursor: number | null = null;
  const seen = new Set<number>();

  for (let pageNumber = 0; pageNumber < MAX_ITEM_PAGES; pageNumber += 1) {
    const params = new URLSearchParams({ status });
    if (cursor !== null) params.set("cursor", String(cursor));
    const payload = await olostepGet(
      `/batches/${encodeURIComponent(batchId)}/items?${params}`,
      signal
    );
    const pageItems = field(payload, "items");
    if (Array.isArray(pageItems)) {
      for (const item of pageItems) {
        items.push({
          customId: fieldText(item, "custom_id"),
          retrieveId: fieldText(item, "retrieve_id"),
          url: fieldText(item, "url"),
        });
      }
    }
    const next = field(payload, "cursor");
    if (next === undefined || next === null) return items;
    const nextCursor = Number(next);
    if (!Number.isFinite(nextCursor)) {
      throw new HttpError("Olostep batch cursor was not a number", 502);
    }
    if (seen.has(nextCursor)) {
      throw new HttpError(`Olostep batch cursor ${nextCursor} repeated`, 502);
    }
    seen.add(nextCursor);
    cursor = nextCursor;
  }

  throw new HttpError("Olostep batch items did not reach a last page", 502);
};

const retrieveHtml = async (retrieveId: string, signal?: AbortSignal) => {
  let last: ScrapeContent = { html: "", markdown: "", jsonContent: null };
  for (let attempt = 0; attempt < RETRIEVE_ATTEMPTS; attempt += 1) {
    last = await retrieveContent(retrieveId, signal, ["html"]);
    if (last.html) return last;
    // Content can lag just after a batch reports completed.
    await sleep(2000 * (attempt + 1), signal);
  }
  return last;
};

interface ScrapedPage {
  url: string;
  html: string;
}

const mapPool = async <T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
) => {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, run)
  );
};

// Batches are async: create -> poll -> list items -> retrieve each retrieve_id.
const scrapeHtmlPages = async (
  urls: string[],
  signal: AbortSignal | undefined,
  onPage: (page: ScrapedPage) => Promise<void>
) => {
  if (!OLOSTEP_API_KEY) {
    throw new HttpError("Olostep is not configured", 503);
  }

  for (let offset = 0; offset < urls.length; offset += BATCH_ITEM_LIMIT) {
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
    const chunk = urls.slice(offset, offset + BATCH_ITEM_LIMIT);
    const batch = await createBatch(chunk, signal);
    console.log(
      `[olostep] batch=${batch.id} urls=${chunk.length} offset=${offset}`
    );
    await waitForBatch(batch.id, signal);

    const completed = await listBatchItems(batch.id, "completed", signal);
    const failed = await listBatchItems(batch.id, "failed", signal);
    if (failed.length > 0) {
      console.log(`[olostep] batch=${batch.id} failed=${failed.length}`);
    }

    await mapPool(completed, RETRIEVE_CONCURRENCY, async (item) => {
      if (!item.retrieveId) return;
      const content = await retrieveHtml(item.retrieveId, signal);
      if (!content.html) return;
      await onPage({ url: item.url, html: content.html });
    });
  }
};

// POST /v1/maps: every URL Olostep knows for a site, in one call (~1 credit,
// plus 1 per extra 1000 URLs). Large sites page with a string `cursor` sent
// back in the body; the response omits it (or sends null) on the last page.
const mapSiteUrls = async (url: string, signal?: AbortSignal) => {
  if (!OLOSTEP_API_KEY) {
    throw new HttpError("Olostep is not configured", 503);
  }
  const urls: string[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();

  for (let page = 0; page < MAP_MAX_PAGES && urls.length < MAP_MAX_URLS; page += 1) {
    const response = await olostepFetch(`${OLOSTEP_BASE}/maps`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(cursor ? { url, cursor } : { url }),
      signal,
    });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) throw olostepError(payload, response.status);

    const pageUrls = field(payload, "urls");
    if (Array.isArray(pageUrls)) {
      for (const item of pageUrls) if (typeof item === "string") urls.push(item);
    }
    const next = fieldText(payload, "cursor");
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  return urls.slice(0, MAP_MAX_URLS);
};

// Credits left on the account, or null when the balance cannot be read
// (the scrape still runs; Olostep answers 402 if credits run out).
const getCredits = async (signal?: AbortSignal): Promise<number | null> => {
  if (!OLOSTEP_API_KEY) return null;
  try {
    // Documented without /v1: https://api.olostep.com/user/credits/info
    const response = await olostepFetch("https://api.olostep.com/user/credits/info", {
      headers: { Authorization: `Bearer ${OLOSTEP_API_KEY}`, Accept: "application/json" },
      signal,
    });
    if (!response.ok) return null;
    const credits = Number(field(await response.json().catch(() => null), "credits"));
    return Number.isFinite(credits) ? credits : null;
  } catch {
    return null;
  }
};

export {
  isOlostepConfigured,
  mapSiteUrls,
  getCredits,
  scrapeUrl,
  scrapeHtmlPages,
  getScrape,
  retrieveContent,
};
