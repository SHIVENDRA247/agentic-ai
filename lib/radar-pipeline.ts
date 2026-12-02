import {
  ALL_CATEGORIES,
  TRUSTED_SOURCES,
  type OpportunityCategory,
  type TrustedSource,
} from "@/config/sources";
import {
  extractAndMatchOpportunitiesBatch,
  GeminiError,
  triageSearchResults,
  understandUserRequest,
} from "./gemini";
import { fetchTinyFishUrls, searchTinyFish, TinyFishError } from "./tinyfish";
import type {
  Opportunity,
  RadarSSEEvent,
  SearchResultItem,
  SourceStatus,
} from "./types";

const EXCLUDE_SOCIAL_DOMAINS = [
  "instagram.com",
  "facebook.com",
  "x.com",
  "twitter.com",
  "linkedin.com",
  "youtube.com",
  "reddit.com",
  "pinterest.com",
  "quora.com",
  "medium.com",
];

function getTodayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function getDateDaysAgoIso(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function slugifyKeyword(keyword: string): string {
  return keyword
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function matchSourceForUrl(url: string): TrustedSource | undefined {
  const host = getHostname(url);
  if (!host) return undefined;
  return TRUSTED_SOURCES.find(
    (s) =>
      host === s.domain.toLowerCase() ||
      host.endsWith(`.${s.domain.toLowerCase()}`)
  );
}

function normalizeForDedupe(str: string): string {
  return str.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function infoRichnessScore(opp: Opportunity): number {
  let score = 0;
  if (opp.deadline_iso) score += 4;
  if (opp.stipend_or_prize) score += 2;
  if (opp.evidence.length > 20) score += 2;
  if (opp.eligibility.length > 15) score += 1;
  score += opp.keyword_matches.length;
  return score;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;

  async function next(): Promise<void> {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await worker(items[current]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    next()
  );
  await Promise.all(workers);
  return results;
}

export interface RadarInput {
  lookingFor: string;
  profile: string;
  categories: string[];
}

export async function runRadarPipeline(
  input: RadarInput,
  emit: (event: RadarSSEEvent) => void
): Promise<void> {
  const todayIso = getTodayIso();
  const afterDate = getDateDaysAgoIso(60);

  const selectedCategories: OpportunityCategory[] = input.categories.includes(
    "All"
  )
    ? []
    : input.categories.filter((c): c is OpportunityCategory =>
        ALL_CATEGORIES.includes(c as OpportunityCategory)
      );

  // STEP 1 - UNDERSTAND
  emit({
    type: "step",
    step: "understand",
    message: "Understanding your profile and goals...",
  });

  const understood = await understandUserRequest({
    lookingFor: input.lookingFor,
    profile: input.profile,
    selectedCategories,
    todayIso,
  });

  console.log("[Step 1 - Understand] Categories:", understood.categories);
  console.log("[Step 1 - Understand] Keywords:", understood.keywords);
  console.log("[Step 1 - Understand] Search queries:", understood.search_queries);

  emit({ type: "understood", data: understood });

  const activeCategories =
    selectedCategories.length > 0 ? selectedCategories : understood.categories;

  const activeSources = TRUSTED_SOURCES.filter((s) =>
    activeCategories.includes(s.category)
  );
  const activeDomains = Array.from(new Set(activeSources.map((s) => s.domain)));

  // Initialize source status map
  const sourceStatusMap = new Map<string, SourceStatus>();
  for (const s of TRUSTED_SOURCES) {
    sourceStatusMap.set(s.name, {
      name: s.name,
      url: s.url,
      domain: s.domain,
      category: s.category,
      jsHeavy: s.jsHeavy,
      status: activeSources.some((a) => a.name === s.name) ? "failed" : "unused",
      opportunitiesCount: 0,
    });
  }

  // STEP 2 - GATHER (A: Search + B: Source listing pages)
  emit({
    type: "step",
    step: "gather",
    message: `Searching ${activeSources.length} trusted sites and open web...`,
  });

  const searchTasks: Array<Promise<SearchResultItem[]>> = [];

  understood.search_queries.forEach((query, index) => {
    searchTasks.push(
      searchTinyFish({
        query,
        location: "IN",
        language: "en",
        after_date: afterDate,
        include_domains: activeDomains,
        logRaw: index === 0,
      }).catch((err) => {
        if (err instanceof TinyFishError && [401, 402, 429].includes(err.status)) {
          throw err;
        }
        console.warn(`[Step 2A] Search failed for "${query}":`, err);
        return [];
      })
    );
  });

  // One extra open-web search with the best query
  if (understood.search_queries[0]) {
    searchTasks.push(
      searchTinyFish({
        query: understood.search_queries[0],
        location: "IN",
        language: "en",
        after_date: afterDate,
        exclude_domains: EXCLUDE_SOCIAL_DOMAINS,
      }).catch((err) => {
        if (err instanceof TinyFishError && [401, 402, 429].includes(err.status)) {
          throw err;
        }
        console.warn("[Step 2A] Open-web search failed:", err);
        return [];
      })
    );
  }

  // B) Prepare source listing URLs + Internshala keyword URLs
  const listingUrls = activeSources.map((s) => s.url);
  const internshalaKeywordUrls: string[] = [];
  if (activeCategories.includes("Internships")) {
    for (const kw of understood.keywords.slice(0, 2)) {
      const slug = slugifyKeyword(kw);
      if (slug) {
        internshalaKeywordUrls.push(
          `https://internshala.com/internships/${slug}-internship/`
        );
      }
    }
  }

  const searchResultArrays = await Promise.all(searchTasks);
  const rawSearchResults = searchResultArrays.flat();

  // Dedupe by URL, max 3 URLs per domain
  const seenUrls = new Set<string>();
  const domainCounts = new Map<string, number>();
  const dedupedSearchResults: SearchResultItem[] = [];

  for (const item of rawSearchResults) {
    if (!item.url || seenUrls.has(item.url)) continue;
    const host = getHostname(item.url);
    const count = domainCounts.get(host) ?? 0;
    if (count >= 3) continue;
    seenUrls.add(item.url);
    domainCounts.set(host, count + 1);
    dedupedSearchResults.push(item);
  }

  console.log(
    `[Step 2 - Gather] Raw search results: ${rawSearchResults.length}, deduped: ${dedupedSearchResults.length}, listing URLs: ${listingUrls.length}`
  );

  // STEP 3 - TRIAGE SEARCH RESULTS
  emit({
    type: "step",
    step: "triage",
    message: "Filtering search results for live opportunities...",
  });

  const triagedPicks = await triageSearchResults({
    results: dedupedSearchResults,
    keywords: understood.keywords,
    todayIso,
  });

  console.log("[Step 3 - Triage] Picked URLs:");
  for (const pick of triagedPicks) {
    console.log(`  - ${pick.url} (${pick.reason})`);
  }

  // Combine listing URLs + triaged URLs + Internshala keyword URLs
  const allUrlsToFetch = Array.from(
    new Set([
      ...listingUrls,
      ...triagedPicks.map((p) => p.url),
      ...internshalaKeywordUrls,
    ])
  );

  // STEP 4 - FETCH
  emit({
    type: "step",
    step: "fetch",
    message: `Reading ${allUrlsToFetch.length} pages...`,
  });

  for (const url of allUrlsToFetch) {
    const matched = matchSourceForUrl(url);
    emit({
      type: "page_reading",
      url,
      label: matched?.name || getHostname(url) || url,
      status: "reading",
    });
  }

  const fetchedMap = await fetchTinyFishUrls(allUrlsToFetch, { useCache: true });

  const pagesToExtract: Array<{
    url: string;
    sourceName: string;
    text: string;
  }> = [];

  for (const url of allUrlsToFetch) {
    const res = fetchedMap.get(url);
    const matchedSource = matchSourceForUrl(url);
    const isInternshalaKeywordUrl = internshalaKeywordUrls.includes(url);
    const chars = res?.text.length ?? 0;

    console.log(
      `[Step 4 - Fetch] ${url} -> ${res?.error ? `FAILED (${res.error})` : `${chars} chars`}${res?.fromCache ? " [cached]" : ""}`
    );

    let status: "ok" | "thin" | "failed" = "failed";
    if (!res || res.error) {
      status = "failed";
    } else if (chars >= 500) {
      status = "ok";
    } else {
      status = "thin";
    }

    emit({
      type: "page_reading",
      url,
      label: matchedSource?.name || getHostname(url) || url,
      status,
    });

    // Update source status for primary listing URLs
    const primarySource = activeSources.find((s) => s.url === url);
    if (primarySource) {
      const entry = sourceStatusMap.get(primarySource.name);
      if (entry) {
        entry.status = status;
        entry.chars = chars;
      }
    }

    // Ignore Internshala keyword URL if it fails or returns thin text
    if (isInternshalaKeywordUrl && status !== "ok") {
      continue;
    }

    if (res && !res.error && chars >= 150) {
      pagesToExtract.push({
        url,
        sourceName: matchedSource?.name || getHostname(url) || "Web Search",
        text: res.text,
      });
    }
  }

  emit({
    type: "sources_update",
    sources: Array.from(sourceStatusMap.values()),
  });

  // STEP 5 - EXTRACT AND MATCH (batched 3 pages per Gemini call, max 2 concurrent, paced)
  emit({
    type: "step",
    step: "extract",
    message: `Extracting and matching opportunities from ${pagesToExtract.length} pages...`,
  });

  const pageBatches: Array<typeof pagesToExtract> = [];
  for (let i = 0; i < pagesToExtract.length; i += 6) {
    pageBatches.push(pagesToExtract.slice(i, i + 6));
  }

  let succeededBatches = 0;
  let lastRateLimitError: GeminiError | null = null;

  const extractedArrays = await runWithConcurrency(
    pageBatches,
    1,
    async (batch) => {
      try {
        const items = await extractAndMatchOpportunitiesBatch({
          pages: batch.map((p) => ({
            pageText: p.text,
            pageUrl: p.url,
            sourceName: p.sourceName,
          })),
          todayIso,
          keywords: understood.keywords,
          profile: input.profile,
        });
        succeededBatches++;
        console.log(
          `[Step 5 - Extract] Batch (${batch.map((b) => b.sourceName).join(", ")}) -> ${items.length} items`
        );
        return items;
      } catch (err) {
        if (err instanceof GeminiError && (err.status === 401 || err.status === 402)) {
          throw err;
        }
        if (err instanceof GeminiError && err.status === 429) {
          lastRateLimitError = err;
          console.warn("[Step 5 - Extract] Batch hit 429 after retries, skipping batch.");
          return [];
        }
        console.warn("[Step 5 - Extract] Batch failed:", err);
        return [];
      }
    }
  );

  if (pageBatches.length > 0 && succeededBatches === 0 && lastRateLimitError) {
    throw lastRateLimitError;
  }

  const allExtracted = extractedArrays.flat();

  // STEP 6 - VALIDATE AND RANK
  let droppedExpiredCount = 0;
  const nonExpired: Opportunity[] = [];

  for (const opp of allExtracted) {
    if (opp.deadline_iso && opp.deadline_iso < todayIso) {
      droppedExpiredCount++;
      continue;
    }
    nonExpired.push(opp);
  }

  console.log(
    `[Step 6 - Validate] Extracted: ${allExtracted.length}, Dropped expired: ${droppedExpiredCount}, Remaining: ${nonExpired.length}`
  );

  // Dedupe by normalized title + organization
  const dedupedMap = new Map<string, Opportunity>();
  for (const opp of nonExpired) {
    const key = `${normalizeForDedupe(opp.title)}::${normalizeForDedupe(opp.organization)}`;
    const existing = dedupedMap.get(key);
    if (!existing || infoRichnessScore(opp) > infoRichnessScore(existing)) {
      dedupedMap.set(key, opp);
    }
  }

  const ranked = Array.from(dedupedMap.values())
    .sort((a, b) => {
      if (b.fit_score !== a.fit_score) {
        return b.fit_score - a.fit_score;
      }
      if (a.deadline_iso && b.deadline_iso) {
        return a.deadline_iso.localeCompare(b.deadline_iso);
      }
      if (a.deadline_iso) return -1;
      if (b.deadline_iso) return 1;
      return 0;
    })
    .slice(0, 30);

  // Count opportunities per source
  for (const opp of ranked) {
    const entry = sourceStatusMap.get(opp.source_name);
    if (entry) {
      entry.opportunitiesCount += 1;
    }
  }

  emit({
    type: "sources_update",
    sources: Array.from(sourceStatusMap.values()),
  });

  emit({
    type: "results",
    opportunities: ranked,
    droppedExpiredCount,
  });

  emit({
    type: "step",
    step: "done",
    message: `Done! Found ${ranked.length} open opportunities.`,
  });
}
