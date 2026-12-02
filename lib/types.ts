import type { OpportunityCategory } from "@/config/sources";

export type OpportunityType =
  | "Internship"
  | "Hackathon"
  | "Competition"
  | "Scholarship"
  | "Fellowship"
  | "Open Source";

export type OpportunityMode =
  | "Online"
  | "In-person"
  | "Hybrid"
  | "Remote"
  | "Unknown";

export interface UnderstandResult {
  categories: OpportunityCategory[];
  keywords: string[];
  skills: string[];
  level: string;
  location_preference: string;
  search_queries: string[];
}

export interface SearchResultItem {
  position?: number;
  title: string;
  snippet: string;
  url: string;
  site_name?: string;
  date?: string;
}

export interface TriagePick {
  url: string;
  reason: string;
}

export interface Opportunity {
  title: string;
  organization: string;
  type: OpportunityType;
  mode: OpportunityMode;
  location: string;
  deadline_text: string;
  deadline_iso: string | null;
  eligibility: string;
  stipend_or_prize: string | null;
  link: string;
  evidence: string;
  keyword_matches: string[];
  fit_score: number;
  why_it_fits: string;
  source_name: string;
}

export type SourceRunStatus = "ok" | "thin" | "failed" | "unused";

export interface SourceStatus {
  name: string;
  url: string;
  domain: string;
  category: OpportunityCategory;
  jsHeavy: boolean;
  status: SourceRunStatus;
  chars?: number;
  opportunitiesCount: number;
}

export type PipelineStepId =
  | "understand"
  | "gather"
  | "triage"
  | "fetch"
  | "extract"
  | "done";

export type RadarSSEEvent =
  | {
      type: "step";
      step: PipelineStepId;
      message: string;
    }
  | {
      type: "understood";
      data: UnderstandResult;
    }
  | {
      type: "page_reading";
      url: string;
      label: string;
      status: "reading" | "ok" | "thin" | "failed";
    }
  | {
      type: "sources_update";
      sources: SourceStatus[];
    }
  | {
      type: "results";
      opportunities: Opportunity[];
      droppedExpiredCount: number;
    }
  | {
      type: "error";
      message: string;
    };
