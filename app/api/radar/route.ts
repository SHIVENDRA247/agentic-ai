import { NextRequest } from "next/server";
import { GeminiError } from "@/lib/gemini";
import { runRadarPipeline } from "@/lib/radar-pipeline";
import { TinyFishError } from "@/lib/tinyfish";
import type { RadarSSEEvent } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  let body: {
    lookingFor?: string;
    profile?: string;
    categories?: string[];
  };

  try {
    body = await req.json();
  } catch {
    return new Response(
      JSON.stringify({ error: "Invalid request body" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const lookingFor = (body.lookingFor ?? "").trim();
  const profile = (body.profile ?? "").trim();
  const categories = Array.isArray(body.categories) ? body.categories : ["All"];

  if (!lookingFor && !profile) {
    return new Response(
      JSON.stringify({
        error: "Please tell us what you are looking for or a bit about yourself.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event: RadarSSEEvent) => {
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
          );
        } catch {
          // Stream closed by client
        }
      };

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          // Stream closed by client
        }
      }, 12_000);

      try {
        await runRadarPipeline(
          { lookingFor, profile, categories },
          sendEvent
        );
      } catch (err) {
        console.error("[/api/radar] Pipeline error:", err);
        let friendlyMessage = "Couldn't reach TinyFish";
        if (err instanceof TinyFishError) {
          friendlyMessage = err.friendlyMessage;
        } else if (err instanceof GeminiError) {
          friendlyMessage = err.friendlyMessage;
        } else if (err instanceof Error && err.message) {
          friendlyMessage = "Something went wrong while scanning opportunities.";
        }
        sendEvent({ type: "error", message: friendlyMessage });
      } finally {
        clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          // Ignore already closed
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
