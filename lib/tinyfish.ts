import type { SearchResultItem } from "./types";

const SEARCH_URL = "https://api.search.tinyfish.ai";
const FETCH_URL = "https://api.fetch.tinyfish.ai";
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_CONCURRENT_TINYFISH = 4;
const MAX_REQUESTS_PER_MINUTE = 25; // Stay safely under 30 req/min limit

export class TinyFishError extends Error {
  status: number;
  friendlyMessage: string;

  constructor(status: number, message: string) {
    super(message);
    this.name = "TinyFishError";
    this.status = status;
    this.friendlyMessage = mapFriendlyError(status);
  }
}

export function mapFriendlyError(status: number): string {
  if (status === 401) return "Your API key looks wrong";
  if (status === 429) return "Too many requests, wait a minute";
  if (status === 402) return "Daily free limit reached";
  return "Couldn't reach TinyFish";
}

function getApiKey(): string {
  const key = process.env.TINYFISH_API_KEY?.trim();
  if (!key) {
    throw new TinyFishError(401, "TINYFISH_API_KEY is missing");
  }
  return key;
}

// Simple semaphore enforcing max 4 parallel TinyFish calls
class Semaphore {
  private max: number;
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(max: number) {
    this.max = max;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const tinyFishSemaphore = new Semaphore(MAX_CONCURRENT_TINYFISH);
const requestTimestamps: number[] = [];

async function waitForRateWindow(): Promise<void> {
  while (true) {
    const now = Date.now();
    // Prune timestamps older than 60s
    while (requestTimestamps.length > 0 && now - requestTimestamps[0] >= 60_000) {
      requestTimestamps.shift();
    }
    if (requestTimestamps.length < MAX_REQUESTS_PER_MINUTE) {
      requestTimestamps.push(now);
      return;
    }
    const waitMs = 60_000 - (now - requestTimestamps[0]) + 200;
    console.warn(`[TinyFish] Approaching 30 RPM limit, pacing for ${waitMs}ms...`);
    await sleep(waitMs);
  }
}

interface CachedPage {
  url: string;
  title: string | null;
  text: string;
  fetchedAt: number;
}

// Persist in-memory cache across Next.js dev HMR reloads
const globalForCache = globalThis as unknown as {
  __tinyFishPageCache?: Map<string, CachedPage>;
};
const pageCache =
  globalForCache.__tinyFishPageCache ?? new Map<string, CachedPage>();
if (!globalForCache.__tinyFishPageCache) {
  globalForCache.__tinyFishPageCache = pageCache;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry429(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  return tinyFishSemaphore.run(async () => {
    const backoffMs = [3000, 6000, 12000];
    for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
      await waitForRateWindow();
      let res: Response;
      try {
        res = await fetch(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        throw new TinyFishError(0, `Network/timeout calling TinyFish: ${msg}`);
      }

      if (res.status === 429 && attempt < backoffMs.length) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const delay =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 30_000)
            : backoffMs[attempt];
        console.warn(
          `[TinyFish] 429 rate limit hit (attempt ${attempt + 1}), retrying in ${delay}ms...`
        );
        await sleep(delay);
        continue;
      }

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new TinyFishError(
          res.status,
          `TinyFish HTTP ${res.status}: ${body.slice(0, 300)}`
        );
      }

      return res;
    }

    throw new TinyFishError(429, "TinyFish rate limit exceeded after retries");
  });
}

export interface SearchParams {
  query: string;
  location?: string;
  language?: string;
  after_date?: string;
  include_domains?: string[];
  exclude_domains?: string[];
  logRaw?: boolean;
}

export async function searchTinyFish(
  params: SearchParams
): Promise<SearchResultItem[]> {
  const apiKey = getApiKey();
  const qs = new URLSearchParams({
    query: params.query,
    location: params.location ?? "IN",
    language: params.language ?? "en",
  });
  if (params.after_date) qs.set("after_date", params.after_date);
  if (params.include_domains && params.include_domains.length > 0) {
    qs.set("include_domains", params.include_domains.join(","));
  }
  if (params.exclude_domains && params.exclude_domains.length > 0) {
    qs.set("exclude_domains", params.exclude_domains.join(","));
  }

  const res = await fetchWithRetry429(
    `${SEARCH_URL}?${qs.toString()}`,
    {
      method: "GET",
      headers: {
        "X-API-Key": apiKey,
      },
    },
    15_000
  );

  const data = (await res.json()) as {
    results?: SearchResultItem[];
    [key: string]: unknown;
  };

  if (params.logRaw) {
    console.log(
      "[TinyFish Search] Raw response of first call:",
      JSON.stringify(data).slice(0, 2000)
    );
  }

  return Array.isArray(data.results) ? data.results : [];
}

export interface FetchedPageResult {
  url: string;
  title: string | null;
  text: string;
  fromCache: boolean;
  error?: string;
}

export async function fetchTinyFishUrls(
  urls: string[],
  options: { useCache?: boolean } = {}
): Promise<Map<string, FetchedPageResult>> {
  const useCache = options.useCache ?? true;
  const output = new Map<string, FetchedPageResult>();
  const uncached: string[] = [];
  const now = Date.now();

  for (const url of urls) {
    if (useCache) {
      const cached = pageCache.get(url);
      if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
        output.set(url, {
          url,
          title: cached.title,
          text: cached.text,
          fromCache: true,
        });
        continue;
      }
    }
    if (!uncached.includes(url)) {
      uncached.push(url);
    }
  }

  if (uncached.length === 0) {
    return output;
  }

  const apiKey = getApiKey();

  // Chunk into batches of max 10 URLs
  const batches: string[][] = [];
  for (let i = 0; i < uncached.length; i += 10) {
    batches.push(uncached.slice(i, i + 10));
  }

  await Promise.all(
    batches.map(async (batch) => {
      try {
        const res = await fetchWithRetry429(
          FETCH_URL,
          {
            method: "POST",
            headers: {
              "X-API-Key": apiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ urls: batch }),
          },
          150_000
        );

        const data = (await res.json()) as {
          results?: Array<{
            url?: string;
            final_url?: string;
            title?: string | null;
            text?: string;
          }>;
          errors?: Array<{ url?: string; error?: string; message?: string }>;
        };

        for (const item of data.results ?? []) {
          const itemUrl = item.url ?? item.final_url;
          if (!itemUrl) continue;
          const text = item.text ?? "";
          const title = item.title ?? null;
          if (useCache) {
            pageCache.set(itemUrl, {
              url: itemUrl,
              title,
              text,
              fetchedAt: Date.now(),
            });
          }
          output.set(itemUrl, {
            url: itemUrl,
            title,
            text,
            fromCache: false,
          });
        }

        for (const errItem of data.errors ?? []) {
          const errUrl = errItem.url;
          if (!errUrl) continue;
          output.set(errUrl, {
            url: errUrl,
            title: null,
            text: "",
            fromCache: false,
            error: errItem.error || errItem.message || "Fetch error",
          });
        }

        // Ensure any URL in batch missing from both results and errors is marked failed
        for (const u of batch) {
          if (!output.has(u)) {
            output.set(u, {
              url: u,
              title: null,
              text: "",
              fromCache: false,
              error: "No result returned",
            });
          }
        }
      } catch (err) {
        // Re-throw auth/rate/credit errors so the pipeline can report them cleanly
        if (err instanceof TinyFishError && [401, 402, 429].includes(err.status)) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : "Batch fetch failed";
        console.error("[TinyFish Fetch] Batch error:", errMsg);
        for (const u of batch) {
          if (!output.has(u)) {
            output.set(u, {
              url: u,
              title: null,
              text: "",
              fromCache: false,
              error: errMsg,
            });
          }
        }
      }
    })
  );

  return output;
}
