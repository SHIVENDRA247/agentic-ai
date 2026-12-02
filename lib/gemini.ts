import { GoogleGenAI } from "@google/genai";
import { ALL_CATEGORIES, type OpportunityCategory } from "@/config/sources";
import type {
  Opportunity,
  OpportunityMode,
  OpportunityType,
  SearchResultItem,
  TriagePick,
  UnderstandResult,
} from "./types";

export class GeminiError extends Error {
  status: number;
  friendlyMessage: string;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GeminiError";
    this.status = status;
    if (status === 401 || status === 403) {
      this.friendlyMessage = "Your API key looks wrong";
    } else if (status === 402) {
      this.friendlyMessage = "Daily free limit reached";
    } else if (status === 429) {
      this.friendlyMessage = "Too many requests, wait a minute";
    } else {
      this.friendlyMessage = "AI service is temporarily unavailable";
    }
  }
}

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_FALLBACK_MODELS = [
  "openrouter/free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3.5-lightning:free",
];

const FALLBACK_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
];

// Remember models that recently hit rate limits or reject response_format
const openRouterCooldownUntil = new Map<string, number>();
const openRouterNoJsonFormat = new Set<string>();

function getOpenRouterReferer(): string {
  if (process.env.NEXT_PUBLIC_APP_URL?.trim()) {
    return process.env.NEXT_PUBLIC_APP_URL.trim();
  }
  if (process.env.VERCEL_URL?.trim()) {
    return `https://${process.env.VERCEL_URL.trim()}`;
  }
  return "http://localhost:3000";
}

function getOpenRouterConfig(): { apiKey: string; models: string[] } | null {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) return null;
  const primary = process.env.OPENROUTER_MODEL?.trim() || "openrouter/free";
  const unique = Array.from(new Set([primary, ...OPENROUTER_FALLBACK_MODELS]));
  const now = Date.now();
  // Prefer models not currently in cooldown; keep cooled-down ones at the end as last resort
  const ready = unique.filter((m) => (openRouterCooldownUntil.get(m) ?? 0) <= now);
  const cooling = unique.filter((m) => (openRouterCooldownUntil.get(m) ?? 0) > now);
  return { apiKey, models: [...ready, ...cooling] };
}

function getGeminiClient(): { ai: GoogleGenAI; models: string[] } {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new GeminiError(401, "OPENROUTER_API_KEY or GEMINI_API_KEY is missing");
  }
  const primary = process.env.GEMINI_MODEL?.trim() || "gemini-flash-lite-latest";
  const models = Array.from(new Set([primary, ...FALLBACK_MODELS]));
  return { ai: new GoogleGenAI({ apiKey }), models };
}

function parseJsonRobust<T>(rawText: string): T {
  let text = rawText.trim();
  // Strip markdown code fences if present
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    // Try extracting the first JSON array or object
    const firstBracket = text.indexOf("[");
    const firstBrace = text.indexOf("{");
    const start =
      firstBracket === -1
        ? firstBrace
        : firstBrace === -1
          ? firstBracket
          : Math.min(firstBracket, firstBrace);
    if (start !== -1) {
      const endChar = text[start] === "[" ? "]" : "}";
      const end = text.lastIndexOf(endChar);
      if (end > start) {
        return JSON.parse(text.slice(start, end + 1)) as T;
      }
    }
    throw new Error(`Invalid JSON from Gemini: ${text.slice(0, 200)}`);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Pace Gemini requests to avoid bursting free-tier RPM limits
let geminiQueueChain: Promise<void> = Promise.resolve();
let lastGeminiCallAt = 0;
const MIN_GEMINI_SPACING_MS = 3500;

function scheduleGeminiSlot(): Promise<void> {
  const next = geminiQueueChain.then(async () => {
    const elapsed = Date.now() - lastGeminiCallAt;
    if (elapsed < MIN_GEMINI_SPACING_MS) {
      await sleep(MIN_GEMINI_SPACING_MS - elapsed);
    }
    lastGeminiCallAt = Date.now();
  });
  geminiQueueChain = next.catch(() => {});
  return next;
}

function parseRetryDelayMs(message: string, retryAfterHeader?: string | null): number | null {
  if (retryAfterHeader) {
    const asSeconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(asSeconds) && asSeconds > 0) {
      return Math.min(Math.ceil(asSeconds * 1000), 15_000);
    }
    const asDate = Date.parse(retryAfterHeader);
    if (!Number.isNaN(asDate)) {
      const diff = asDate - Date.now();
      if (diff > 0) {
        return Math.min(diff, 15_000);
      }
    }
  }
  const match = message.match(/retry in\s+([\d.]+)\s*s/i);
  if (!match) return null;
  const secs = Number(match[1]);
  if (!Number.isFinite(secs) || secs <= 0) return null;
  return Math.min(Math.ceil(secs * 1000) + 500, 15_000);
}

function isFreeOpenRouterModel(model: string): boolean {
  return model === "openrouter/free" || model.endsWith(":free");
}

async function generateJsonViaOpenRouter<T>(
  prompt: string,
  apiKey: string,
  models: string[]
): Promise<T> {
  const rateLimitBackoffMs = [2000, 4000];
  const transientBackoffMs = [1500];
  let lastError: GeminiError | null = null;
  let sawDailyFreeLimit = false;

  for (const model of models) {
    // If OpenRouter already reported account-wide daily free limit, skip remaining :free models
    if (sawDailyFreeLimit && isFreeOpenRouterModel(model)) {
      continue;
    }

    let rateAttempt = 0;
    let transientAttempt = 0;
    let useJsonFormat = !openRouterNoJsonFormat.has(model);

    while (true) {
      await scheduleGeminiSlot();
      try {
        const body: Record<string, unknown> = {
          model,
          messages: [
            {
              role: "system",
              content:
                "You are a precise JSON API. Always respond with valid JSON only, no markdown or extra commentary.",
            },
            { role: "user", content: prompt },
          ],
          temperature: 0.2,
        };
        if (useJsonFormat) {
          body.response_format = { type: "json_object" };
        }

        const res = await fetch(OPENROUTER_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": getOpenRouterReferer(),
            "X-Title": "Opportunity Radar",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(25_000),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          const lower = errText.toLowerCase();
          console.error(
            `[OpenRouter] Error on model "${model}" (status=${res.status}): ${errText.slice(0, 400)}`
          );

          if (res.status === 401 || res.status === 403) {
            throw new GeminiError(401, errText);
          }
          if (res.status === 402) {
            throw new GeminiError(402, errText);
          }

          // Some free models reject response_format: json_object with 400; remember and retry without it
          if (
            res.status === 400 &&
            useJsonFormat &&
            (lower.includes("response_format") || lower.includes("json_object"))
          ) {
            openRouterNoJsonFormat.add(model);
            useJsonFormat = false;
            continue;
          }

          if (res.status === 404) {
            openRouterCooldownUntil.set(model, Date.now() + 5 * 60_000);
            lastError = lastError ?? new GeminiError(404, errText);
            break;
          }

          if (res.status === 429) {
            const isDailyFreeLimit =
              lower.includes("free-models-per-day") ||
              lower.includes("requests per day");

            if (isDailyFreeLimit) {
              sawDailyFreeLimit = true;
              openRouterCooldownUntil.set(model, Date.now() + 5 * 60_000);
              lastError = new GeminiError(402, errText);
              break;
            }

            if (rateAttempt < rateLimitBackoffMs.length) {
              const headerDelay = parseRetryDelayMs(
                errText,
                res.headers.get("retry-after")
              );
              const jitter = Math.floor(Math.random() * 400);
              const delay = (headerDelay ?? rateLimitBackoffMs[rateAttempt]) + jitter;
              rateAttempt++;
              console.warn(
                `[OpenRouter] 429 on "${model}" (attempt ${rateAttempt}), retrying in ${delay}ms...`
              );
              await sleep(delay);
              continue;
            }

            openRouterCooldownUntil.set(model, Date.now() + 60_000);
            lastError = new GeminiError(429, errText);
            break;
          }

          if (res.status >= 500 && transientAttempt < transientBackoffMs.length) {
            const delay = transientBackoffMs[transientAttempt];
            transientAttempt++;
            console.warn(
              `[OpenRouter] ${res.status} on "${model}" (attempt ${transientAttempt}), retrying in ${delay}ms...`
            );
            await sleep(delay);
            continue;
          }

          lastError = lastError ?? new GeminiError(res.status, errText);
          break;
        }

        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null } }>;
        };
        const content = data.choices?.[0]?.message?.content?.trim() || "";
        if (!content) {
          throw new Error("Empty response from OpenRouter");
        }
        return parseJsonRobust<T>(content);
      } catch (err: unknown) {
        if (err instanceof GeminiError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const lower = msg.toLowerCase();
        console.error(`[OpenRouter] Exception on "${model}": ${msg.slice(0, 300)}`);

        const isTransient =
          lower.includes("timeout") ||
          lower.includes("aborted") ||
          lower.includes("fetch failed") ||
          lower.includes("empty response") ||
          lower.includes("invalid json");

        if (isTransient && transientAttempt < transientBackoffMs.length) {
          const delay = transientBackoffMs[transientAttempt];
          transientAttempt++;
          await sleep(delay);
          continue;
        }

        lastError = lastError ?? new GeminiError(503, msg);
        break;
      }
    }
  }

  throw (
    lastError ??
    new GeminiError(503, "All OpenRouter models failed or are unavailable")
  );
}

async function generateJson<T>(prompt: string): Promise<T> {
  const openRouter = getOpenRouterConfig();
  if (openRouter) {
    return generateJsonViaOpenRouter<T>(
      prompt,
      openRouter.apiKey,
      openRouter.models
    );
  }

  const { ai, models } = getGeminiClient();
  const rateLimitBackoffMs = [2500];
  const transientBackoffMs = [2000, 4000];

  let lastError: GeminiError | null = null;

  for (const model of models) {
    let rateAttempt = 0;
    let transientAttempt = 0;

    while (true) {
      await scheduleGeminiSlot();
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            temperature: 0.2,
            abortSignal: AbortSignal.timeout(30_000),
          },
        });
        const text = response.text?.trim() || "";
        if (!text) {
          throw new Error("Empty response from Gemini");
        }
        return parseJsonRobust<T>(text);
      } catch (err: unknown) {
        if (err instanceof GeminiError) throw err;
        const status =
          typeof err === "object" && err !== null && "status" in err
            ? Number((err as { status: unknown }).status)
            : 500;
        const msg = err instanceof Error ? err.message : String(err);
        const lower = msg.toLowerCase();

        console.error(
          `[Gemini] Error on model "${model}" (status=${status}): ${msg.slice(0, 400)}`
        );

        if (
          lower.includes("api key") ||
          lower.includes("api_key_invalid") ||
          lower.includes("unauthorized") ||
          lower.includes("permission_denied") ||
          status === 401 ||
          status === 403
        ) {
          throw new GeminiError(401, msg);
        }

        // If model is not found / unsupported, try next fallback model
        if (
          status === 404 ||
          lower.includes("not found") ||
          lower.includes("is not supported") ||
          lower.includes("model_not_found")
        ) {
          console.warn(
            `[Gemini] Model "${model}" unavailable, trying next fallback model...`
          );
          lastError = new GeminiError(404, msg);
          break;
        }

        const isRateLimit =
          status === 429 ||
          lower.includes("quota") ||
          lower.includes("resource_exhausted") ||
          lower.includes("rate limit");

        if (isRateLimit) {
          const isDailyQuota =
            lower.includes("per day") || lower.includes("requests_per_day");
          if (!isDailyQuota && rateAttempt < rateLimitBackoffMs.length) {
            const delay =
              parseRetryDelayMs(msg) ?? rateLimitBackoffMs[rateAttempt];
            rateAttempt++;
            console.warn(
              `[Gemini] 429 rate limit hit (attempt ${rateAttempt}), retrying in ${delay}ms...`
            );
            await sleep(delay);
            continue;
          }
          console.warn(
            `[Gemini] Quota/rate limit exhausted on "${model}", trying next fallback model...`
          );
          lastError = new GeminiError(429, msg);
          break;
        }

        // Transient 5xx, network, or JSON parse error: retry
        const isTransient =
          status >= 500 ||
          status === 0 ||
          lower.includes("overloaded") ||
          lower.includes("unavailable") ||
          lower.includes("fetch failed") ||
          lower.includes("econnreset") ||
          lower.includes("etimedout") ||
          lower.includes("empty response") ||
          lower.includes("invalid json");

        if (isTransient && transientAttempt < transientBackoffMs.length) {
          const delay = transientBackoffMs[transientAttempt];
          transientAttempt++;
          console.warn(
            `[Gemini] Transient error on "${model}" (attempt ${transientAttempt}), retrying in ${delay}ms...`
          );
          await sleep(delay);
          continue;
        }

        lastError = new GeminiError(status || 500, msg);
        break;
      }
    }
  }

  throw (
    lastError ??
    new GeminiError(503, "All Gemini models failed or are unavailable")
  );
}

export async function understandUserRequest(params: {
  lookingFor: string;
  profile: string;
  selectedCategories: OpportunityCategory[];
  todayIso: string;
}): Promise<UnderstandResult> {
  const categoryHint =
    params.selectedCategories.length > 0
      ? `The user selected these categories: ${params.selectedCategories.join(", ")}. Prioritize these.`
      : `Choose the most relevant categories from: ${ALL_CATEGORIES.join(", ")}.`;

  const prompt = `You are helping an Indian college student find currently open opportunities.
Today's date: ${params.todayIso}

What they are looking for:
${params.lookingFor || "Any relevant opportunities"}

Student profile:
${params.profile || "Indian college student"}

${categoryHint}

Return a JSON object with exactly these keys:
{
  "categories": [array of 1 to 6 strings from: "Internships", "Hackathons", "Competitions", "Scholarships", "Fellowships", "Open Source"],
  "keywords": [5 to 8 short, specific keywords, e.g. "machine learning", "NLP", "Python", "stipend"],
  "skills": [list of skills inferred from profile and query],
  "level": one of "1st year" | "2nd year" | "3rd year" | "final year" | "graduate",
  "location_preference": "remote" | "<city>" | "any",
  "search_queries": [5 short, specific search queries combining keywords with opportunity words like "internship apply", "hackathon registration open", "scholarship 2026-27 last date", "fellowship 2027 apply"]
}`;

  const raw = await generateJson<Partial<UnderstandResult>>(prompt);

  const validCats = (raw.categories ?? []).filter((c): c is OpportunityCategory =>
    ALL_CATEGORIES.includes(c as OpportunityCategory)
  );

  return {
    categories:
      params.selectedCategories.length > 0
        ? params.selectedCategories
        : validCats.length > 0
          ? validCats
          : [...ALL_CATEGORIES],
    keywords: Array.isArray(raw.keywords) ? raw.keywords.slice(0, 8) : [],
    skills: Array.isArray(raw.skills) ? raw.skills : [],
    level: raw.level || "3rd year",
    location_preference: raw.location_preference || "any",
    search_queries: Array.isArray(raw.search_queries)
      ? raw.search_queries.slice(0, 5)
      : [params.lookingFor || "student internships hackathons india"],
  };
}

export async function triageSearchResults(params: {
  results: SearchResultItem[];
  keywords: string[];
  todayIso: string;
}): Promise<TriagePick[]> {
  if (params.results.length === 0) return [];

  const compact = params.results.map((r, i) => ({
    index: i,
    title: r.title,
    snippet: r.snippet?.slice(0, 240) ?? "",
    url: r.url,
    date: r.date ?? null,
  }));

  const prompt = `You are triaging web search results for an Indian college student.
Today's date: ${params.todayIso}
User keywords: ${params.keywords.join(", ")}

Pick up to 8 most promising URLs that look like a SPECIFIC opportunity page or a LIVE listing page.
Reject listicles ("top 10", "best", "how to", "tips"), news recaps, winners/results pages, and anything clearly past its date.

Search results:
${JSON.stringify(compact, null, 2)}

Return a JSON array of objects:
[{ "url": "...", "reason": "short reason why this looks like a live/specific opportunity" }]`;

  const raw = await generateJson<unknown>(prompt);
  if (!Array.isArray(raw)) return [];

  return raw
    .filter(
      (item): item is TriagePick =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as TriagePick).url === "string" &&
        (item as TriagePick).url.startsWith("http")
    )
    .slice(0, 8);
}

const VALID_TYPES: OpportunityType[] = [
  "Internship",
  "Hackathon",
  "Competition",
  "Scholarship",
  "Fellowship",
  "Open Source",
];

const VALID_MODES: OpportunityMode[] = [
  "Online",
  "In-person",
  "Hybrid",
  "Remote",
  "Unknown",
];

export interface PageExtractionInput {
  pageText: string;
  pageUrl: string;
  sourceName: string;
}

export async function extractAndMatchOpportunitiesBatch(params: {
  pages: PageExtractionInput[];
  todayIso: string;
  keywords: string[];
  profile: string;
}): Promise<Opportunity[]> {
  if (params.pages.length === 0) return [];

  const perPageCharLimit = params.pages.length === 1 ? 20_000 : 5_000;
  const formattedPages = params.pages
    .map(
      (p, idx) =>
        `=== PAGE ${idx + 1} | Source: ${p.sourceName} | URL: ${p.pageUrl} ===\n${p.pageText.slice(0, perPageCharLimit)}`
    )
    .join("\n\n");

  const prompt = `Today's date: ${params.todayIso}
User keywords: ${params.keywords.join(", ")}
Student profile: ${params.profile || "Indian college student"}

You are given ${params.pages.length} web page(s) below.
Extract ONLY real, specific opportunities that are currently open or upcoming as of today (${params.todayIso}).
Ignore ads, navigation, and expired items. If a page only shows past dates or the program is between cycles, extract nothing from that page.
NEVER invent or guess deadlines.

Return a JSON array (max 10 items per page, max 25 items total):
[{
  "page_index": 1-based integer matching the PAGE number above,
  "title": "string",
  "organization": "string",
  "type": "Internship" | "Hackathon" | "Competition" | "Scholarship" | "Fellowship" | "Open Source",
  "mode": "Online" | "In-person" | "Hybrid" | "Remote" | "Unknown",
  "location": "string",
  "deadline_text": "string (exact deadline text or 'Not listed')",
  "deadline_iso": "YYYY-MM-DD or null",
  "eligibility": "one line string",
  "stipend_or_prize": "string or null",
  "link": "the specific opportunity URL if present in the page, otherwise the page URL",
  "evidence": "short quote from the page showing the deadline or open status",
  "keyword_matches": ["which user keywords it matches"],
  "fit_score": 1-10 integer based on keywords, skills, level, location,
  "why_it_fits": "one sentence written directly to the student"
}]

Pages:
${formattedPages}`;

  const raw = await generateJson<unknown>(prompt);
  if (!Array.isArray(raw)) return [];

  return raw
    .filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).title === "string"
    )
    .slice(0, 25)
    .map((item) => {
      const pageIdx = Number(item.page_index);
      const sourcePage =
        Number.isInteger(pageIdx) &&
        pageIdx >= 1 &&
        pageIdx <= params.pages.length
          ? params.pages[pageIdx - 1]
          : params.pages[0];

      const type = VALID_TYPES.includes(item.type as OpportunityType)
        ? (item.type as OpportunityType)
        : "Internship";
      const mode = VALID_MODES.includes(item.mode as OpportunityMode)
        ? (item.mode as OpportunityMode)
        : "Unknown";
      const rawScore = Number(item.fit_score);
      const fitScore = Number.isFinite(rawScore)
        ? Math.max(1, Math.min(10, Math.round(rawScore)))
        : 5;
      const rawLink =
        typeof item.link === "string" && item.link.startsWith("http")
          ? item.link
          : sourcePage.pageUrl;
      const deadlineIso =
        typeof item.deadline_iso === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(item.deadline_iso.trim())
          ? item.deadline_iso.trim()
          : null;

      return {
        title: String(item.title).trim(),
        organization: String(item.organization || sourcePage.sourceName).trim(),
        type,
        mode,
        location: String(item.location || "India / Online").trim(),
        deadline_text: String(item.deadline_text || "Not listed").trim(),
        deadline_iso: deadlineIso,
        eligibility: String(
          item.eligibility || "Check link for eligibility"
        ).trim(),
        stipend_or_prize: item.stipend_or_prize
          ? String(item.stipend_or_prize).trim()
          : null,
        link: rawLink,
        evidence: String(item.evidence || "").trim(),
        keyword_matches: Array.isArray(item.keyword_matches)
          ? item.keyword_matches.map((k) => String(k))
          : [],
        fit_score: fitScore,
        why_it_fits: String(
          item.why_it_fits || "Matches your profile and interests."
        ).trim(),
        source_name: sourcePage.sourceName,
      };
    });
}

export async function extractAndMatchOpportunities(params: {
  pageText: string;
  pageUrl: string;
  sourceName: string;
  todayIso: string;
  keywords: string[];
  profile: string;
}): Promise<Opportunity[]> {
  return extractAndMatchOpportunitiesBatch({
    pages: [
      {
        pageText: params.pageText,
        pageUrl: params.pageUrl,
        sourceName: params.sourceName,
      },
    ],
    todayIso: params.todayIso,
    keywords: params.keywords,
    profile: params.profile,
  });
}
