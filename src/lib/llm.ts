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

/**
 * Strips verbose comment blocks that LLMs dump into Dockerfiles as reasoning.
 * Keeps single-line comments (# Stage X, # Install deps, etc.) but removes
 * consecutive blocks of 3+ comment lines which are almost always LLM verbosity.
 * Also collapses duplicate blank lines and removes redundant duplicate COPY/RUN layers.
 */
function sanitizeDockerfile(dockerfile: string): string {
  const lines = dockerfile.split("\n");
  const result: string[] = [];
  let consecutiveComments = 0;
  let commentBuffer: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("#")) {
      consecutiveComments++;
      commentBuffer.push(line);
      // Flush short comment runs (<=2 lines) immediately — these are useful labels
      if (consecutiveComments <= 2) {
        // hold in buffer, will flush when non-comment found
      }
    } else {
      // Flush the comment buffer: only keep if it was a short run (<=2 lines)
      if (commentBuffer.length > 0) {
        if (consecutiveComments <= 2) {
          result.push(...commentBuffer);
        }
        // else: drop the verbose comment block entirely
        commentBuffer = [];
        consecutiveComments = 0;
      }
      result.push(line);
    }
  }
  // Flush any trailing comments
  if (commentBuffer.length > 0 && consecutiveComments <= 2) {
    result.push(...commentBuffer);
  }

  // Collapse 3+ consecutive blank lines to a single blank line
  const collapsed: string[] = [];
  let blankRun = 0;
  for (const line of result) {
    if (line.trim() === "") {
      blankRun++;
      if (blankRun <= 1) collapsed.push(line);
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }

  return collapsed.join("\n").trim();
}

/**
 * Builds a concise, structured BUILD METADATA block to inject into LLM prompts.
 * This gives Gemini ground-truth facts instead of making it infer from raw files.
 */
function buildBuildMetaBlock(meta: import("./analyzer").BuildMeta): string {
  const lines: string[] = ["=== BUILD METADATA (ground truth — follow exactly) ==="];
  lines.push(`NX_DETECTED=${meta.hasNx}`);
  lines.push(`PRISMA_DETECTED=${meta.hasPrisma}`);
  if (meta.nxBuildTarget)  lines.push(`NX_BUILD_COMMAND=${meta.nxBuildTarget}`);
  if (meta.nxBuildOutput)  lines.push(`NX_BUILD_OUTPUT=${meta.nxBuildOutput}`);
  if (meta.nxMainEntry)    lines.push(`NX_MAIN_ENTRY=${meta.nxMainEntry}`);
  lines.push(`DATABASES_NEEDED=${meta.databases.length > 0 ? meta.databases.join(", ") : "none"}`);
  lines.push(`EXPOSED_PORT=${meta.exposedPort}`);
  lines.push(`HAS_EXISTING_DOCKERFILE=${meta.hasExistingDockerfile}`);
  lines.push("=== END BUILD METADATA ===");
  return lines.join("\n");
}

export async function askGemini(prompt: string, retries = 5): Promise<string> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await getAI().models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          // Disable thinking mode — burns extra tokens on free-tier TPM quota.
          thinkingConfig: { thinkingBudget: 0 },
        },
      });
      return response.text || "";
    } catch (err: unknown) {
      const errStr = err instanceof Error ? err.message : String(err);
      const isLast = attempt >= retries;

      // 429 / RESOURCE_EXHAUSTED — honour the suggested retry delay
      if (errStr.includes("429") || errStr.includes("RESOURCE_EXHAUSTED")) {
        const delayMatch = errStr.match(/retryDelay\\":\\"(\d+)s/) ||
                           errStr.match(/"retryDelay":"(\d+)s/) ||
                           errStr.match(/retry in (\d+)/i);
        const delaySec = delayMatch ? parseInt(delayMatch[1], 10) : 60;
        if (!isLast) {
          console.warn(`[LLM] Rate limited (429). Retrying in ${delaySec}s (attempt ${attempt}/${retries})...`);
          await new Promise((r) => setTimeout(r, delaySec * 1000));
          continue;
        }
      }

      // 503 / 502 / UNAVAILABLE — transient server overload, retry with fixed backoff
      if (
        errStr.includes("503") || errStr.includes("502") ||
        errStr.includes("UNAVAILABLE") || errStr.includes("Service Unavailable") ||
        errStr.includes("high demand") || errStr.includes("overloaded")
      ) {
        const delaySec = 15 * attempt; // 15s, 30s, 45s, 60s...
        if (!isLast) {
          console.warn(`[LLM] Service unavailable (503). Retrying in ${delaySec}s (attempt ${attempt}/${retries})...`);
          await new Promise((r) => setTimeout(r, delaySec * 1000));
          continue;
        }
      }

      throw err; // Non-retryable (4xx other than 429) or exhausted retries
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

  const { buildMeta } = analysis;
  const metaBlock = buildBuildMetaBlock(buildMeta);

  const prompt = `You are an expert devops engineer and docker specialist.
Analyze the following repository structure and files:

Detected stack: ${analysis.detectedStack.join(", ")}

${metaBlock}

File List:
${filesList}

Relevant File Contents:
${configsContext}

Based on this project structure, generate a production-ready, highly-optimized Dockerfile AND a docker-compose.yml.

=== CRITICAL RULES ===
1. **Detect ALL external service dependencies** from .env.example, .env, config files, and source code:
   - MongoDB (look for MONGODB_URL, MONGO_URI, mongoose imports) → add a 'mongo' service using image mongo:7
   - PostgreSQL (look for DATABASE_URL, pg imports, postgres) → add a 'postgres' service using image postgres:16-alpine
   - Redis (look for REDIS_URL, REDIS_HOST, ioredis/redis imports) → add a 'redis' service using image redis:7-alpine
   - MySQL (look for MYSQL_URL, mysql imports) → add a 'mysql' service using image mysql:8
   - **If the app needs a database/service, it MUST be in docker-compose.yml with proper networking.**
2. Use multi-stage builds if appropriate (Node.js, Go, Rust, Java) to keep image sizes small.
3. Leverage Docker layer caching: copy dependency manifests (package.json, requirements.txt, go.mod) and install deps BEFORE copying source code.
4. Expose the correct port (from BUILD METADATA above, or check .env.example and config files).
5. Set ALL required environment variables as defaults in the Dockerfile ENV instruction AND in docker-compose.yml environment section.
   - For apps needing MongoDB: set MONGODB_URL=mongodb://mongo:27017/<dbname>
   - For apps needing PostgreSQL: set DATABASE_URL=postgresql://postgres:password@postgres:5432/<dbname>?schema=public
   - For JWT apps: provide a default JWT_SECRET.
   - For NODE_ENV: set NODE_ENV=production.
6. CMD/ENTRYPOINT: **Do NOT use PM2 or process managers** inside the container.
   - If BUILD METADATA provides an NX_MAIN_ENTRY, use CMD ["node", "<NX_MAIN_ENTRY>"].
   - Never use 'npm start' if the start script uses pm2 — use node directly.
7. The docker-compose.yml must:
   - Include all dependent services (databases, caches, etc.)
   - Set depends_on for the app service to wait for databases
   - Use named volumes for database data persistence
   - Pass all required env vars to the app service
8. **ABSOLUTE RULE — No hallucinated files**: Every path in a COPY instruction MUST exist in the File List provided above.
   - Do NOT invent or assume shell scripts (docker-entrypoint.sh, start.sh, entrypoint.sh, etc.) unless they appear in the File List.
   - Do NOT copy config files, migration files, or any other file unless it is explicitly listed in the File List.
   - If you need an entrypoint script and one does NOT exist in the repo, use RUN + CMD instead of a COPY+ENTRYPOINT pattern.
   - Violating this rule causes a guaranteed build failure.
9. **Keep the Dockerfile clean and minimal**:
   - Write ZERO multi-line comment blocks. Each instruction may have at most ONE short comment line above it (e.g. # Install dependencies).
   - NO reasoning, NO explanations, NO "TODO", NO "Option 1/2/3" text inside the Dockerfile.
   - NO duplicate instructions: never COPY the same file twice, never run npm ci twice in the same stage.
   - In a multi-stage build: each stage does exactly one job. The builder installs ALL deps and builds. The runner only copies artefacts.
10. **Nx Monorepo builds** (if NX_DETECTED=true in BUILD METADATA):
    - Always install ALL dependencies (dev + prod) in the builder stage: use RUN npm ci (no --omit=dev flag).
    - Run Prisma generate before the Nx build if Prisma is detected: RUN npx prisma generate && NX_BUILD_COMMAND.
    - The runner stage must use node:lts-alpine and add RUN apk add --no-cache openssl (required by Prisma on Alpine).
    - Copy from builder to runner in this order:
        a. COPY --from=builder /app/NX_BUILD_OUTPUT ./NX_BUILD_OUTPUT  (the compiled JS)
        b. COPY --from=builder /app/src/prisma ./src/prisma  (REQUIRED if Prisma detected — the schema must be present for migrate deploy)
    - The runner stage needs its own production node_modules: COPY package.json package-lock.json ./ && RUN npm ci --omit=dev.
    - For Prisma migrations at runtime: use CMD ["/bin/sh", "-c", "npx prisma migrate deploy && node NX_MAIN_ENTRY"].
    - **The src/prisma copy is MANDATORY when Prisma is used** — without it, 'prisma migrate deploy' crashes with "schema path doesn't exist".
11. **Prisma on Alpine** requires libssl: always add RUN apk add --no-cache openssl in any stage that runs Prisma CLI.

Your response MUST contain exactly two markdown code blocks:
1. Dockerfile wrapped in \`\`\`dockerfile
2. docker-compose.yml wrapped in \`\`\`yaml

Keep both files concise and production-ready. No verbose comments inside the code blocks.`;

  const response = await askGemini(prompt);

  const rawDockerfile = extractBlock(response, "dockerfile") || cleanCodeResponse(response);
  const dockerCompose = extractBlock(response, "yaml") || extractBlock(response, "docker-compose") || undefined;
  const dockerfile = sanitizeDockerfile(rawDockerfile);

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

  const { buildMeta } = analysis;
  const metaBlock = buildBuildMetaBlock(buildMeta);

  const prompt = `You are an expert devops engineer and docker specialist.
We tried to build a Dockerfile for this codebase, but it failed.

Here is the Codebase context:
Detected stack: ${analysis.detectedStack.join(", ")}

${metaBlock}

File List:
${filesList}

Relevant File Contents:
${configsContext}

Here is the Dockerfile we tried to build:
\`\`\`dockerfile
${previousDockerfile}
\`\`\`

Here is the Error (could be a build error OR a runtime container crash log):
\`\`\`
${buildError}
\`\`\`

Task:
1. Reason about why the build or runtime failed based on the error output and codebase context.
2. Write a short explanation of the fix.
3. Provide the corrected, updated Dockerfile.

=== CRITICAL RULES to follow in your fix ===
- **Prisma schema path errors**: If the error says "schema path doesn't exist" or "src/prisma/schema.prisma not found":
  - The runner stage is missing the Prisma schema. Add after the dist copy:
    COPY --from=builder /app/src/prisma ./src/prisma
  - This is required because 'npx prisma migrate deploy' reads package.json to find the schema path, then looks for it on disk.
- **Do NOT use PM2** or any process manager inside the container. Use direct node/npm commands.
  - If package.json "start" uses pm2, use CMD ["node", "src/index.js"] or the correct entrypoint (check "main" in package.json).
- **Set all required env vars** as ENV defaults in the Dockerfile so it can start without needing external .env files:
  - MongoDB: set ENV MONGODB_URL=mongodb://mongo:27017/<appname> (if MongoDB is needed)
  - JWT: set ENV JWT_SECRET=dockerforge-default-secret
  - NODE_ENV: set ENV NODE_ENV=production
- **If the error mentions "Cannot connect to MongoDB/database"**, the Dockerfile itself is likely fine — the issue is a missing service. In that case, keep the Dockerfile the same.
- Ensure multi-stage builds are only used if the repo has a build step (TypeScript compile, webpack, etc.). If it's pure JS, use a single stage.
- **ABSOLUTE RULE — No hallucinated files**: Every path in a COPY instruction MUST exist in the File List provided above.
  - Do NOT invent helper scripts (docker-entrypoint.sh, start.sh, entrypoint.sh, etc.) unless they appear in the File List.
  - If the previous Dockerfile failed because it tried to COPY a file that does not exist (e.g. "/docker-entrypoint.sh: not found"), remove that COPY instruction entirely and replace the ENTRYPOINT pattern with a plain CMD.
  - This is the most common cause of build failures — always cross-check every COPY path against the File List.
- **Keep the Dockerfile clean and minimal**:
  - Write ZERO multi-line comment blocks. At most one short comment per instruction.
  - NO reasoning, NO explanations, NO "TODO" inside the Dockerfile.
  - NO duplicate instructions: never COPY the same file twice, never run the same install command twice.

Your response MUST contain the updated Dockerfile inside a single markdown code block:
\`\`\`dockerfile
[your corrected Dockerfile content here]
\`\`\`

Also provide a SHORT (2-3 sentence) description of what went wrong and how you fixed it before the code block.`;

  const response = await askGemini(prompt);

  const rawDockerfile = extractBlock(response, "dockerfile") || cleanCodeResponse(response);
  const dockerfile = sanitizeDockerfile(rawDockerfile);
  const explanation = response.split("```")[0].trim();

  return {
    dockerfile,
    explanation,
  };
}