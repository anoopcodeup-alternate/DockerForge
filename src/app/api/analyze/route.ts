import { runForgeAgent } from "@/lib/agent";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const { repoUrl } = await request.json();
    if (!repoUrl) {
      return Response.json(
        { success: false, error: "Repository URL is required" },
        { status: 400 }
      );
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        function sendEvent(event: string, data: unknown) {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        }

        try {
          const result = await runForgeAgent(repoUrl, (progress) => {
            sendEvent("progress", progress);
          });

          sendEvent("complete", result);
          controller.close();
        } catch (err: unknown) {
          sendEvent("error", { message: err instanceof Error ? err.message : String(err) });
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
      },
    });
  } catch (error: unknown) {
    return Response.json(
      { success: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}