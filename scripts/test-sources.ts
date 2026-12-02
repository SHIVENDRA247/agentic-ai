import "dotenv/config";
import dotenv from "dotenv";
import path from "path";
import { TRUSTED_SOURCES } from "../config/sources";
import { fetchTinyFishUrls } from "../lib/tinyfish";

// Load .env.local if present
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

async function main() {
  if (!process.env.TINYFISH_API_KEY?.trim()) {
    console.error("Error: TINYFISH_API_KEY is not set in .env.local or environment.");
    process.exit(1);
  }

  console.log(`Testing ${TRUSTED_SOURCES.length} trusted sources via TinyFish Fetch...\n`);
  const urls = TRUSTED_SOURCES.map((s) => s.url);
  const results = await fetchTinyFishUrls(urls, { useCache: false });

  const rows = TRUSTED_SOURCES.map((source) => {
    const res = results.get(source.url);
    const chars = res?.text.length ?? 0;
    let status = "failed";
    if (res && !res.error) {
      status = chars >= 500 ? "ok" : "thin";
    }
    const preview = res?.error
      ? `ERROR: ${res.error}`
      : (res?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);

    return {
      Name: source.name,
      Status: status,
      Chars: chars,
      Preview: preview,
    };
  });

  console.table(rows);

  const okCount = rows.filter((r) => r.Status === "ok").length;
  const thinCount = rows.filter((r) => r.Status === "thin").length;
  const failedCount = rows.filter((r) => r.Status === "failed").length;
  console.log(
    `\nSummary: ${okCount} ok, ${thinCount} thin (<500 chars), ${failedCount} failed`
  );
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
