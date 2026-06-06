import { GoogleGenAI } from "@google/genai";
import { CodebaseAnalysis } from "./analyzer";

// Lazily initialized to avoid crashing at module load time (before Next.js injects .env.local)
let _ai: GoogleGenAI | null = null;
function getAI(): GoogleGenAI {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY environment variable is not set. Add it to .env.local");
  }
  if (!_ai) {
    _ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return _ai;
}

function extractBlock(text: string, lang: string): string | null {
  const regex = new RegExp("```" + lang + "\\s*\\n([\\s\\S]*?)\\n```", "i");
  const match = text.match(regex);
  return match ? match[1].trim() : null;
}

// Fallback for code blocks without custom labels, or when only code is returned
function cleanCodeResponse(text: string): string {
  // If the whole output is wrapped in standard ``` or ```lang
  const match = text.match(/```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```/i);
  if (match) return match[1].trim();
  
  // If there are no markdown blocks but it starts with FROM or standard Dockerfile commands
  if (text.includes("FROM ") || text.includes("RUN ") || text.includes("CMD ")) {
    return text.trim();
  }
  return text.trim();
}

export async function askGemini(prompt: string, retries = 3): Promise<string> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await getAI().models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          // Disable thinking mode — it burns hundreds of extra "thought" tokens per call
          // even for simple prompts, rapidly exhausting free-tier TPM quota.
          thinkingConfig: { thinkingBudget: 0 },
        },
      });
      return response.text || "";
    } catch (err: unknown) {
      const errStr = err instanceof Error ? err.message : String(err);

      // Parse 429 rate-limit and retry with the suggested delay
      if (errStr.includes("429") || errStr.includes("RESOURCE_EXHAUSTED")) {
        const delayMatch = errStr.match(/retryDelay\\":\\"(\d+)s/) ||
                           errStr.match(/"retryDelay":"(\d+)s/) ||
                           errStr.match(/retry in (\d+)/i);
        const delaySec = delayMatch ? parseInt(delayMatch[1], 10) : 60;

        if (attempt < retries) {
          console.warn(`[LLM] Rate limited. Retrying in ${delaySec}s (attempt ${attempt}/${retries})...`);
          await new Promise((r) => setTimeout(r, delaySec * 1000));
          continue;
        }
      }
      throw err; // Non-retryable or exhausted retries
    }
  }
  throw new Error("askGemini: exhausted all retries");
}

export async function generateDockerfile(analysis: CodebaseAnalysis): Promise<{
  dockerfile: string;
  dockerCompose?: string;
}> {
  const filesList = analysis.fileTree.join("\n");
  let configsContext = "";
  for (const [filename, content] of Object.entries(analysis.configFiles)) {
    configsContext += `\n--- FILE: ${filename} ---\n${content}\n`;
  }

  const prompt = `You are an expert devops engineer and docker specialist.
Analyze the following repository structure and files:

Detected stack: ${analysis.detectedStack.join(", ")}

File List:
${filesList}

Relevant File Contents:
${configsContext}

Based on this project structure, generate a production-ready, highly-optimized Dockerfile.
Rules:
1. Use multi-stage builds if appropriate (e.g. for Node.js build steps, Go, Rust, Java) to keep image sizes small.
2. Leverage Docker layer caching by copying package definitions (e.g., package.json, requirements.txt, go.mod) and installing dependencies BEFORE copying the rest of the source code.
3. Expose the correct ports (look for configuration files or port references in source files).
4. Set appropriate environment variables (default production mode, etc.).
5. Provide a valid CMD/ENTRYPOINT that starts the application correctly.
6. Also generate a simple 'docker-compose.yml' configuration that can run this container (include port mappings and env variables, but keep it simple).

Your response MUST contain two markdown code blocks:
One for the Dockerfile wrapped in \`\`\`dockerfile
Another for the docker-compose.yml wrapped in \`\`\`yaml

Make sure the code blocks are clean and correct. Do not include markdown comments inside the code block.`;

  const response = await askGemini(prompt);

  const dockerfile = extractBlock(response, "dockerfile") || cleanCodeResponse(response);
  const dockerCompose = extractBlock(response, "yaml") || extractBlock(response, "docker-compose") || undefined;

  return {
    dockerfile,
    dockerCompose,
  };
}

export async function fixDockerfile(
  previousDockerfile: string,
  buildError: string,
  analysis: CodebaseAnalysis
): Promise<{
  dockerfile: string;
  explanation: string;
}> {
  const filesList = analysis.fileTree.join("\n");
  let configsContext = "";
  for (const [filename, content] of Object.entries(analysis.configFiles)) {
    configsContext += `\n--- FILE: ${filename} ---\n${content}\n`;
  }

  const prompt = `You are an expert devops engineer and docker specialist.
We tried to build a Dockerfile for this codebase, but the build failed.

Here is the Codebase context:
Detected stack: ${analysis.detectedStack.join(", ")}
File List:
${filesList}

Relevant File Contents:
${configsContext}

Here is the Dockerfile we tried to build:
\`\`\`dockerfile
${previousDockerfile}
\`\`\`

Here is the Build Error:
\`\`\`
${buildError}
\`\`\`

Task:
1. Reason about why the build failed based on the error output and the codebase contents.
2. Write a short explanation of the fix.
3. Provide the corrected, updated Dockerfile.

Your response MUST contain the updated Dockerfile inside a single markdown code block:
\`\`\`dockerfile
[your corrected Dockerfile content here]
\`\`\`

Also provide a short description of what went wrong and how you fixed it before the code block.`;

  const response = await askGemini(prompt);

  const dockerfile = extractBlock(response, "dockerfile") || cleanCodeResponse(response);
  const explanation = response.split("```")[0].trim();

  return {
    dockerfile,
    explanation,
  };
}