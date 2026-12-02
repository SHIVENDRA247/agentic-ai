"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpDown,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Loader2,
  MapPin,
  Moon,
  Radar,
  Search,
  Sparkles,
  Sun,
  Trophy,
  UserCheck,
} from "lucide-react";
import {
  ALL_CATEGORIES,
  TRUSTED_SOURCES,
  type OpportunityCategory,
} from "@/config/sources";
import type {
  Opportunity,
  OpportunityType,
  PipelineStepId,
  RadarSSEEvent,
  SourceStatus,
  UnderstandResult,
} from "@/lib/types";

const EXAMPLES = [
  {
    label: "Paid AI/ML internship, 3rd year B.Tech",
    lookingFor: "Paid AI/ML or data science internship, remote or Bangalore",
    profile:
      "3rd year B.Tech CSE student in Pune. Skills: Python, PyTorch, scikit-learn, NLP, FastAPI. Looking for summer/remote internships with stipend.",
    categories: ["Internships"] as string[],
  },
  {
    label: "Hackathons for beginners in web dev",
    lookingFor: "Beginner-friendly web development or AI hackathons open now",
    profile:
      "2nd year B.Tech IT student in Delhi NCR. Skills: React, Next.js, TypeScript, Tailwind CSS, Node.js. Interested in online or Delhi/NCR hackathons.",
    categories: ["Hackathons"] as string[],
  },
  {
    label: "Scholarships for engineering students",
    lookingFor: "Merit or need-based scholarships and fellowships for engineering",
    profile:
      "1st/2nd year B.E. engineering student in Bengaluru, 8.9 CGPA, family income under 6 LPA, interested in STEM scholarships and research fellowships.",
    categories: ["Scholarships", "Fellowships"] as string[],
  },
];

const UI_STEPS: Array<{ id: string; label: string }> = [
  { id: "understand", label: "Understanding you" },
  { id: "gather", label: "Searching trusted sites" },
  { id: "fetch", label: "Reading pages" },
  { id: "extract", label: "Matching" },
  { id: "done", label: "Done" },
];

function mapPipelineStepToIndex(step: PipelineStepId | null): number {
  if (!step) return -1;
  if (step === "understand") return 0;
  if (step === "gather" || step === "triage") return 1;
  if (step === "fetch") return 2;
  if (step === "extract") return 3;
  if (step === "done") return 4;
  return -1;
}

const TYPE_BADGE_STYLES: Record<OpportunityType, string> = {
  Internship:
    "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800",
  Hackathon:
    "bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/60 dark:text-purple-300 dark:border-purple-800",
  Competition:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800",
  Scholarship:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800",
  Fellowship:
    "bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/60 dark:text-teal-300 dark:border-teal-800",
  "Open Source":
    "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800",
};

function daysUntil(deadlineIso: string | null): number | null {
  if (!deadlineIso) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(`${deadlineIso}T00:00:00`);
  if (Number.isNaN(target.getTime())) return null;
  return Math.ceil((target.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}

function getScoreStyle(score: number): string {
  if (score >= 8) {
    return "bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-700";
  }
  if (score >= 5) {
    return "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-700";
  }
  return "bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700";
}

const INITIAL_SOURCES: SourceStatus[] = TRUSTED_SOURCES.map((s) => ({
  ...s,
  status: "unused",
  opportunitiesCount: 0,
}));

export default function HomePage() {
  const [darkMode, setDarkMode] = useState(false);
  const [lookingFor, setLookingFor] = useState("");
  const [profile, setProfile] = useState("");
  const [selectedCategories, setSelectedCategories] = useState<string[]>(["All"]);

  const [isLoading, setIsLoading] = useState(false);
  const [currentStep, setCurrentStep] = useState<PipelineStepId | null>(null);
  const [stepMessage, setStepMessage] = useState("");
  const [understood, setUnderstood] = useState<UnderstandResult | null>(null);
  const [readingPages, setReadingPages] = useState<
    Array<{
      url: string;
      label: string;
      status: "reading" | "ok" | "thin" | "failed";
    }>
  >([]);
  const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [droppedExpiredCount, setDroppedExpiredCount] = useState(0);
  const [sources, setSources] = useState<SourceStatus[]>(INITIAL_SOURCES);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Result filters
  const [typeFilter, setTypeFilter] = useState<string>("All");
  const [closingSoonOnly, setClosingSoonOnly] = useState(false);
  const [sortBy, setSortBy] = useState<"fit" | "deadline">("fit");

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
  }, [darkMode]);

  const toggleCategory = (cat: string) => {
    if (cat === "All") {
      setSelectedCategories(["All"]);
      return;
    }
    const withoutAll = selectedCategories.filter((c) => c !== "All");
    if (withoutAll.includes(cat)) {
      const next = withoutAll.filter((c) => c !== cat);
      setSelectedCategories(next.length === 0 ? ["All"] : next);
    } else {
      setSelectedCategories([...withoutAll, cat]);
    }
  };

  const applyExample = (ex: (typeof EXAMPLES)[number]) => {
    setLookingFor(ex.lookingFor);
    setProfile(ex.profile);
    setSelectedCategories(ex.categories);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lookingFor.trim() && !profile.trim()) {
      setErrorMsg("Tell us what you are looking for or a little about yourself.");
      return;
    }

    setIsLoading(true);
    setHasSearched(true);
    setErrorMsg(null);
    setCurrentStep("understand");
    setStepMessage("Starting Opportunity Radar...");
    setUnderstood(null);
    setReadingPages([]);
    setOpportunities([]);
    setDroppedExpiredCount(0);
    setSources(INITIAL_SOURCES);
    setTypeFilter("All");
    setClosingSoonOnly(false);

    try {
      const res = await fetch("/api/radar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lookingFor,
          profile,
          categories: selectedCategories,
        }),
      });

      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(errData.error || "Something went wrong.");
      }

      const reader = res.body?.getReader();
      if (!reader) {
        throw new Error("Unable to read response stream.");
      }

      const decoder = new TextDecoder();
      let buffer = "";
      let receivedTerminal = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() ?? "";

        for (const chunk of chunks) {
          const line = chunk
            .split("\n")
            .find((l) => l.startsWith("data: "));
          if (!line) continue;

          try {
            const event = JSON.parse(line.slice(6)) as RadarSSEEvent;
            if (event.type === "step") {
              setCurrentStep(event.step);
              setStepMessage(event.message);
            } else if (event.type === "understood") {
              setUnderstood(event.data);
            } else if (event.type === "page_reading") {
              setReadingPages((prev) => {
                const idx = prev.findIndex((p) => p.url === event.url);
                if (idx >= 0) {
                  const copy = [...prev];
                  copy[idx] = {
                    url: event.url,
                    label: event.label,
                    status: event.status,
                  };
                  return copy;
                }
                return [
                  ...prev,
                  { url: event.url, label: event.label, status: event.status },
                ];
              });
            } else if (event.type === "sources_update") {
              setSources(event.sources);
            } else if (event.type === "results") {
              receivedTerminal = true;
              setOpportunities(event.opportunities);
              setDroppedExpiredCount(event.droppedExpiredCount);
            } else if (event.type === "error") {
              receivedTerminal = true;
              setErrorMsg(event.message);
            }
          } catch {
            // Ignore malformed SSE chunk
          }
        }
      }

      if (!receivedTerminal) {
        setErrorMsg(
          "The scan timed out or the connection was interrupted. Try selecting fewer categories and searching again."
        );
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : "";
      const lower = raw.toLowerCase();
      if (
        lower.includes("network") ||
        lower.includes("failed to fetch") ||
        lower.includes("abort") ||
        lower.includes("body stream")
      ) {
        setErrorMsg(
          "Connection interrupted while scanning. Please try again or narrow your categories."
        );
      } else {
        setErrorMsg(raw || "Couldn't reach Opportunity Radar");
      }
    } finally {
      setIsLoading(false);
    }
  };

  const filteredOpportunities = useMemo(() => {
    let list = [...opportunities];
    if (typeFilter !== "All") {
      list = list.filter((o) => o.type === typeFilter);
    }
    if (closingSoonOnly) {
      list = list.filter((o) => {
        const d = daysUntil(o.deadline_iso);
        return d !== null && d >= 0 && d <= 7;
      });
    }
    if (sortBy === "deadline") {
      list.sort((a, b) => {
        if (a.deadline_iso && b.deadline_iso) {
          return a.deadline_iso.localeCompare(b.deadline_iso);
        }
        if (a.deadline_iso) return -1;
        if (b.deadline_iso) return 1;
        return b.fit_score - a.fit_score;
      });
    } else {
      list.sort((a, b) => {
        if (b.fit_score !== a.fit_score) return b.fit_score - a.fit_score;
        if (a.deadline_iso && b.deadline_iso) {
          return a.deadline_iso.localeCompare(b.deadline_iso);
        }
        if (a.deadline_iso) return -1;
        if (b.deadline_iso) return 1;
        return 0;
      });
    }
    return list;
  }, [opportunities, typeFilter, closingSoonOnly, sortBy]);

  const activeStepIdx = mapPipelineStepToIndex(currentStep);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 transition-colors dark:bg-slate-950 dark:text-slate-100">
      {/* Top Bar */}
      <header className="border-b border-slate-200/80 bg-white/80 backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm">
              <Radar className="h-5 w-5" />
            </div>
            <span className="text-lg font-bold tracking-tight">
              Opportunity Radar
            </span>
          </div>
          <button
            type="button"
            onClick={() => setDarkMode((v) => !v)}
            aria-label="Toggle dark mode"
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 shadow-sm transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {darkMode ? (
              <>
                <Sun className="h-4 w-4 text-amber-400" />
                <span className="hidden sm:inline">Light</span>
              </>
            ) : (
              <>
                <Moon className="h-4 w-4 text-indigo-600" />
                <span className="hidden sm:inline">Dark</span>
              </>
            )}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
        {/* Hero */}
        <section className="mb-8 text-center">
          <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 sm:text-4xl dark:text-white">
            Opportunity Radar
          </h1>
          <p className="mt-2 text-base text-slate-600 sm:text-lg dark:text-slate-400">
            Live opportunities from 20 trusted sources, matched to you
          </p>
        </section>

        {/* Search & Profile Form */}
        <section className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm sm:p-7 dark:border-slate-800 dark:bg-slate-900">
          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="grid gap-5 md:grid-cols-2">
              <div>
                <label
                  htmlFor="lookingFor"
                  className="mb-1.5 block text-sm font-semibold text-slate-700 dark:text-slate-200"
                >
                  What are you looking for?
                </label>
                <textarea
                  id="lookingFor"
                  rows={3}
                  value={lookingFor}
                  onChange={(e) => setLookingFor(e.target.value)}
                  placeholder="e.g. paid ML internship, remote, or AI hackathons open right now"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 transition focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:placeholder-slate-500 dark:focus:bg-slate-800"
                />
              </div>

              <div>
                <label
                  htmlFor="profile"
                  className="mb-1.5 block text-sm font-semibold text-slate-700 dark:text-slate-200"
                >
                  About you
                </label>
                <textarea
                  id="profile"
                  rows={3}
                  value={profile}
                  onChange={(e) => setProfile(e.target.value)}
                  placeholder="Course, year, college/city, skills, interests (e.g. 3rd year B.Tech CSE in Pune, Python, React, PyTorch)"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 transition focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:placeholder-slate-500 dark:focus:bg-slate-800"
                />
              </div>
            </div>

            {/* Category Chips */}
            <div>
              <span className="mb-2 block text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Categories
              </span>
              <div className="flex flex-wrap gap-2">
                {["All", ...ALL_CATEGORIES].map((cat) => {
                  const active = selectedCategories.includes(cat);
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => toggleCategory(cat)}
                      className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition sm:text-sm ${
                        active
                          ? "border-indigo-600 bg-indigo-600 text-white shadow-sm"
                          : "border-slate-200 bg-slate-50 text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-indigo-700"
                      }`}
                    >
                      {cat}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Example Buttons + Submit */}
            <div className="flex flex-col gap-4 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Try an example:
                </span>
                {EXAMPLES.map((ex) => (
                  <button
                    key={ex.label}
                    type="button"
                    onClick={() => applyExample(ex)}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-indigo-600 dark:hover:text-indigo-300"
                  >
                    {ex.label}
                  </button>
                ))}
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Scanning live sources...
                  </>
                ) : (
                  <>
                    <Search className="h-4 w-4" />
                    Find opportunities
                  </>
                )}
              </button>
            </div>
          </form>
        </section>

        {/* Friendly Error */}
        {errorMsg && (
          <div className="mt-6 flex items-center gap-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3.5 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
            <AlertCircle className="h-5 w-5 shrink-0 text-red-600 dark:text-red-400" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Live Progress Tracker */}
        {(isLoading || currentStep !== null) && (
          <section className="mt-6 rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
                <Sparkles className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <span>{stepMessage || "Working..."}</span>
              </div>
              {droppedExpiredCount > 0 && currentStep === "done" && (
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Filtered out {droppedExpiredCount} expired{" "}
                  {droppedExpiredCount === 1 ? "item" : "items"}
                </span>
              )}
            </div>

            {/* 5 Stepper Pills */}
            <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
              {UI_STEPS.map((st, idx) => {
                const isDone =
                  activeStepIdx > idx || currentStep === "done";
                const isActive =
                  activeStepIdx === idx && currentStep !== "done";
                return (
                  <div
                    key={st.id}
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                      isDone
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                        : isActive
                          ? "border-indigo-300 bg-indigo-50 text-indigo-800 dark:border-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300"
                          : "border-slate-200 bg-slate-50 text-slate-400 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-500"
                    }`}
                  >
                    {isDone ? (
                      <Check className="h-3.5 w-3.5 shrink-0" />
                    ) : isActive ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-current opacity-40" />
                    )}
                    <span className="truncate">{st.label}</span>
                  </div>
                );
              })}
            </div>

            {/* Extracted Keywords */}
            {understood && understood.keywords.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Understood keywords:
                </span>
                {understood.keywords.map((kw) => (
                  <span
                    key={kw}
                    className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300"
                  >
                    {kw}
                  </span>
                ))}
              </div>
            )}

            {/* Reading Pages Pills */}
            {readingPages.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Pages:
                </span>
                {readingPages.map((p) => (
                  <span
                    key={p.url}
                    title={p.url}
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                      p.status === "ok"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                        : p.status === "thin"
                          ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                          : p.status === "failed"
                            ? "border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300"
                            : "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        p.status === "ok"
                          ? "bg-emerald-500"
                          : p.status === "thin"
                            ? "bg-amber-500"
                            : p.status === "failed"
                              ? "bg-red-500"
                              : "animate-pulse bg-indigo-500"
                      }`}
                    />
                    {p.label}
                  </span>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Results Section */}
        {hasSearched && !isLoading && (
          <section className="mt-8 space-y-5">
            {/* Filters Bar */}
            {opportunities.length > 0 && (
              <div className="flex flex-col gap-3 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    "All",
                    "Internship",
                    "Hackathon",
                    "Competition",
                    "Scholarship",
                    "Fellowship",
                    "Open Source",
                  ].map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTypeFilter(t)}
                      className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                        typeFilter === t
                          ? "bg-indigo-600 text-white"
                          : "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setClosingSoonOnly((v) => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                      closingSoonOnly
                        ? "border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300"
                        : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    <Clock className="h-3.5 w-3.5" />
                    Closing soon (≤7d)
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setSortBy((s) => (s === "fit" ? "deadline" : "fit"))
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                  >
                    <ArrowUpDown className="h-3.5 w-3.5" />
                    Sort: {sortBy === "fit" ? "Best match" : "Deadline"}
                  </button>
                </div>
              </div>
            )}

            {/* Results Grid or Friendly Empty State */}
            {filteredOpportunities.length > 0 ? (
              <div className="grid gap-5 md:grid-cols-2">
                {filteredOpportunities.map((opp, idx) => {
                  const daysLeft = daysUntil(opp.deadline_iso);
                  const isUrgent =
                    daysLeft !== null && daysLeft >= 0 && daysLeft <= 7;

                  return (
                    <article
                      key={`${opp.link}-${idx}`}
                      className="flex flex-col justify-between rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm transition hover:shadow-md dark:border-slate-800 dark:bg-slate-900"
                    >
                      <div>
                        {/* Header: Type Badge + Fit Score Circle */}
                        <div className="flex items-start justify-between gap-3">
                          <div className="space-y-1.5">
                            <span
                              className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                                TYPE_BADGE_STYLES[opp.type]
                              }`}
                            >
                              {opp.type}
                            </span>
                            <h2 className="text-lg font-bold leading-snug text-slate-900 dark:text-white">
                              {opp.title}
                            </h2>
                            <p className="text-sm font-medium text-slate-600 dark:text-slate-400">
                              {opp.organization}
                            </p>
                          </div>

                          <div
                            title={`Fit score: ${opp.fit_score}/10`}
                            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 text-sm font-bold ${getScoreStyle(
                              opp.fit_score
                            )}`}
                          >
                            {opp.fit_score}
                          </div>
                        </div>

                        {/* Meta Info */}
                        <div className="mt-4 space-y-2 text-xs text-slate-600 dark:text-slate-300">
                          <div className="flex items-center gap-2">
                            <MapPin className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                            <span>
                              {opp.mode} • {opp.location}
                            </span>
                          </div>

                          <div className="flex items-center gap-2">
                            <Calendar
                              className={`h-3.5 w-3.5 shrink-0 ${
                                isUrgent
                                  ? "text-red-500"
                                  : opp.deadline_iso
                                    ? "text-slate-400"
                                    : "text-slate-400"
                              }`}
                            />
                            {opp.deadline_iso ? (
                              <span
                                className={
                                  isUrgent
                                    ? "font-semibold text-red-600 dark:text-red-400"
                                    : ""
                                }
                              >
                                {opp.deadline_text} ({opp.deadline_iso})
                                {isUrgent && daysLeft !== null
                                  ? ` — ${daysLeft === 0 ? "Today!" : `${daysLeft}d left`}`
                                  : ""}
                              </span>
                            ) : (
                              <span className="text-slate-400 dark:text-slate-500">
                                Deadline not listed - check link
                              </span>
                            )}
                          </div>

                          {opp.stipend_or_prize && (
                            <div className="flex items-center gap-2">
                              <Trophy className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                              <span className="font-medium">
                                {opp.stipend_or_prize}
                              </span>
                            </div>
                          )}

                          <div className="flex items-start gap-2">
                            <UserCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                            <span>{opp.eligibility}</span>
                          </div>
                        </div>

                        {/* Why it fits */}
                        <p className="mt-3.5 rounded-xl bg-slate-50 px-3 py-2 text-xs italic text-slate-700 dark:bg-slate-800/70 dark:text-slate-300">
                          {opp.why_it_fits}
                        </p>

                        {/* Matched Keywords */}
                        {opp.keyword_matches.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {opp.keyword_matches.map((kw) => (
                              <span
                                key={kw}
                                className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300"
                              >
                                {kw}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Card Footer */}
                      <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3.5 dark:border-slate-800">
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          via {opp.source_name}
                        </span>
                        <a
                          href={opp.link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700"
                        >
                          Apply / View
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              !errorMsg && (
                <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
                  <p className="text-base font-semibold text-slate-800 dark:text-slate-200">
                    No currently open opportunities matched your filters.
                  </p>
                  <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
                    Try selecting &ldquo;All&rdquo; categories, broadening your
                    keywords, or clearing the &ldquo;Closing soon&rdquo; filter.
                  </p>
                </div>
              )
            )}
          </section>
        )}

        {/* Collapsible Sources Panel */}
        <section className="mt-8 rounded-2xl border border-slate-200/90 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <button
            type="button"
            onClick={() => setSourcesOpen((v) => !v)}
            className="flex w-full items-center justify-between px-5 py-4 text-left"
          >
            <div className="flex items-center gap-2.5">
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                Sources ({TRUSTED_SOURCES.length})
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Trusted Indian &amp; global portals
              </span>
            </div>
            {sourcesOpen ? (
              <ChevronUp className="h-4 w-4 text-slate-500" />
            ) : (
              <ChevronDown className="h-4 w-4 text-slate-500" />
            )}
          </button>

          {sourcesOpen && (
            <div className="grid gap-2.5 border-t border-slate-100 p-5 sm:grid-cols-2 lg:grid-cols-3 dark:border-slate-800">
              {sources.map((src) => {
                const dotColor =
                  src.status === "ok"
                    ? "bg-emerald-500"
                    : src.status === "thin"
                      ? "bg-amber-500"
                      : src.status === "failed"
                        ? "bg-red-500"
                        : "bg-slate-300 dark:bg-slate-600";

                return (
                  <div
                    key={src.name}
                    className="flex items-center justify-between rounded-xl border border-slate-100 bg-slate-50/70 px-3 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-800/50"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        title={`Status: ${src.status}`}
                        className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotColor}`}
                      />
                      <div className="min-w-0">
                        <a
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block truncate font-medium text-slate-800 hover:text-indigo-600 dark:text-slate-200 dark:hover:text-indigo-400"
                        >
                          {src.name}
                        </a>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {src.category}
                          {src.jsHeavy ? " • jsHeavy" : ""}
                        </span>
                      </div>
                    </div>
                    <span className="ml-2 shrink-0 rounded-md bg-white px-2 py-0.5 font-semibold text-slate-700 shadow-xs dark:bg-slate-900 dark:text-slate-300">
                      {src.opportunitiesCount}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
