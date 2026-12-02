# Opportunity Radar

**Opportunity Radar** is a Next.js web app that helps Indian college students discover **currently open** internships, hackathons, competitions, scholarships, fellowships, and open-source programs matched to their profile using live web data.

It uses **TinyFish** (Search + Fetch APIs) to gather live opportunity pages from 20 trusted Indian and global portals and **OpenRouter** (free tier, or Google Gemini as fallback) to understand student profiles, triage search results, extract structured opportunity details, and score fit — streaming live progress to the UI via Server-Sent Events (SSE).

## Setup (4 Steps)

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Add API keys to `.env.local`**
   Copy `.env.example` to `.env.local` (or edit the existing `.env.local`) and fill in your keys:
   ```env
   TINYFISH_API_KEY=your_tinyfish_api_key_here
   OPENROUTER_API_KEY=your_openrouter_api_key_here
   OPENROUTER_MODEL=openrouter/free
   ```

3. **Test all 20 trusted sources**
   ```bash
   npm run test:sources
   ```
   This fetches all 20 source URLs with TinyFish Fetch and prints a table of `Name`, `Status`, `Chars`, and the first 120 characters of extracted text.

4. **Start the development server**
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000) in your browser.

## Adding or Removing Sources

All 20 trusted portals are defined in [`config/sources.ts`](config/sources.ts) in the `TRUSTED_SOURCES` array. Each entry has:
```ts
{
  name: "Source Name",
  url: "https://example.com/listings",
  domain: "example.com",
  category: "Internships" | "Hackathons" | "Competitions" | "Scholarships" | "Fellowships" | "Open Source",
  jsHeavy: boolean,
}
```
Add, edit, or remove entries in `TRUSTED_SOURCES` and restart/refresh to pick them up immediately.

## Note on `jsHeavy` Sources

Sources marked `jsHeavy: true` (such as Hack2skill, DoraHacks, Unstop, Kaggle, and Buddy4Study) rely heavily on client-side JavaScript rendering and may return thin text (`< 500` characters) when retrieved with the TinyFish **Fetch** API. These sources are strong candidates for upgrading to the **TinyFish Agent API** (`POST https://agent.tinyfish.ai/v1/automation/run-sse`) in a future version.
