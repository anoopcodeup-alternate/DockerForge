import { askGemini } from "@/lib/llm";

export async function GET() {
  try {
    const response = await askGemini(
      "Reply with only: Gemini is working"
    );

    return Response.json({
      success: true,
      response,
    });
  } catch (error) {
    return Response.json({
      success: false,
      error: String(error),
    });
  }
}
