import fs from "fs";
import path from "path";
import { cloneRepo } from "./github";
import { analyzeRepo } from "./analyzer";
import { generateDockerfile, fixDockerfile } from "./llm";
import { dockerBuild, dockerRun, cleanupContainer, cleanupImage } from "./docker";

export interface AgentProgress {
  event: string;
  message: string;
  attempt?: number;
  data?: Record<string, unknown>;
}

export interface AgentResult {
  success: boolean;
  dockerfile?: string;
  dockerCompose?: string;
  error?: string;
  detectedStack?: string[];
  buildAttempts: number;
}

/**
 * Validates that every COPY instruction in the Dockerfile references paths
 * that actually exist in the cloned repository directory.
 * Returns an error string if any hallucinated paths are found, null if all OK.
 */
function validateDockerfileCopyPaths(dockerfile: string, repoDir: string): string | null {
  const missingPaths: string[] = [];

  // Match all COPY instructions (including multi-line with \)
  const copyRegex = /^COPY\s+((?:--[a-z]+=\S+\s+)*)([\s\S]+?)\s+\S+\s*$/gim;
  let match;

  while ((match = copyRegex.exec(dockerfile)) !== null) {
    const flags = match[1] || "";
    const sourcesPart = match[2].trim();

    // Skip COPY --from= instructions (copying from another build stage, not from disk)
    if (/--from=/i.test(flags)) continue;

    // Split source tokens (COPY supports multiple sources before the last dest)
    const tokens = sourcesPart.split(/\s+/);
    // Last token is the destination — skip it
    const sources = tokens.slice(0, -1);

    for (const src of sources) {
      // Skip wildcards, globs, and special tokens
      if (src.includes("*") || src.includes("?") || src === "." || src === "./") continue;
      // Skip if it looks like a flag that leaked in
      if (src.startsWith("--")) continue;

      const fullPath = path.join(repoDir, src);
      if (!fs.existsSync(fullPath)) {
        missingPaths.push(src);
      }
    }
  }

  if (missingPaths.length === 0) return null;

  return (
    `The Dockerfile references files/directories that do NOT exist in the repository:\n` +
    missingPaths.map(p => `  - "${p}" not found`).join("\n") +
    `\n\nRemove these COPY instructions or replace them with a valid alternative (e.g., use CMD instead of ENTRYPOINT+COPY for scripts).`
  );
}

function parseExposedPort(dockerfile: string): number {
  const match = dockerfile.match(/EXPOSE\s+(\d+)/i);
  if (match) {
    const port = parseInt(match[1], 10);
    if (!isNaN(port)) return port;
  }
  // Fallback: look for explicit port env var patterns only
  if (/PORT[=\s]+3000/i.test(dockerfile)) return 3000;
  if (/PORT[=\s]+8080/i.test(dockerfile)) return 8080;
  if (/PORT[=\s]+8000/i.test(dockerfile)) return 8000;
  return 8080; // Default fallback
}

export async function runForgeAgent(
  repoUrl: string,
  onProgress: (progress: AgentProgress) => void
): Promise<AgentResult> {
  let targetDir = "";
  const tag = `dockerforge-${Date.now()}`;
  const containerName = `dockerforge-run-${Date.now()}`;
  let buildAttempts = 0;

  try {
    // 1. Clone repository
    onProgress({ event: "clone_start", message: "Cloning GitHub repository..." });
    targetDir = await cloneRepo(repoUrl);
    onProgress({ event: "clone_success", message: `Repository cloned to ${targetDir}` });

    // 2. Scan and analyze
    onProgress({ event: "analyze_start", message: "Scanning codebase layout and file contents..." });
    const analysis = await analyzeRepo(targetDir);
    const { buildMeta } = analysis;
    const metaHints: string[] = [];
    if (buildMeta.hasNx) metaHints.push(`Nx (build: ${buildMeta.nxBuildTarget}, entry: ${buildMeta.nxMainEntry})`);
    if (buildMeta.hasPrisma) metaHints.push("Prisma ORM");
    if (buildMeta.databases.length) metaHints.push(`DBs: ${buildMeta.databases.join(", ")}`);
    const metaSummary = metaHints.length ? ` | ${metaHints.join(" | ")}` : "";
    onProgress({
      event: "analyze_success",
      message: `Analysis completed. Detected stack: ${analysis.detectedStack.join(", ")}${metaSummary}`,
      data: { detectedStack: analysis.detectedStack, fileTreeLength: analysis.fileTree.length }
    });

    // 3. Generate initial Dockerfile (with user-visible retry on transient errors)
    onProgress({ event: "generate_start", message: "Asking Gemini to generate Dockerfile & docker-compose.yml..." });
    let generatedResult: Awaited<ReturnType<typeof generateDockerfile>> | null = null;
    const llmMaxRetries = 3;
    for (let llmAttempt = 1; llmAttempt <= llmMaxRetries; llmAttempt++) {
      try {
        generatedResult = await generateDockerfile(analysis);
        break;
      } catch (err: unknown) {
        const errStr = err instanceof Error ? err.message : String(err);
        const isTransient = /503|502|UNAVAILABLE|high demand|overloaded|Service Unavailable/i.test(errStr);
        if (isTransient && llmAttempt < llmMaxRetries) {
          const waitSec = 15 * llmAttempt;
          onProgress({
            event: "generate_start",
            message: `Gemini is temporarily unavailable (503). Retrying in ${waitSec}s... (attempt ${llmAttempt}/${llmMaxRetries})`
          });
          await new Promise((r) => setTimeout(r, waitSec * 1000));
          continue;
        }
        throw err; // Non-transient or exhausted retries
      }
    }
    if (!generatedResult) throw new Error("Gemini failed to generate a Dockerfile after retries.");

    let dockerfile = generatedResult.dockerfile;
    const dockerCompose = generatedResult.dockerCompose;

    if (!dockerfile) {
      throw new Error("Gemini failed to generate a valid Dockerfile.");
    }

    // Deterministic patch: if Prisma is detected and the runner stage is missing
    // the prisma schema copy, inject it automatically (avoids "schema path doesn't exist" crash)
    if (buildMeta.hasPrisma && dockerfile.includes("AS runner")) {
      const hasPrismaCopy = /COPY\s+--from=builder[^\n]*\/prisma/i.test(dockerfile);
      if (!hasPrismaCopy) {
        // Find the last COPY --from=builder line in the runner stage and insert after it
        dockerfile = dockerfile.replace(
          /(COPY\s+--from=builder\s+[^\n]+\/dist[^\n]*)/i,
          "$1\nCOPY --from=builder /app/src/prisma ./src/prisma"
        );
        onProgress({
          event: "generate_start",
          message: "Applied Prisma schema copy patch (src/prisma required for migrate deploy)."
        });
      }
    }

    onProgress({
      event: "generate_success",
      message: "Initial Dockerfile generated successfully.",
      data: { dockerfile, dockerCompose }
    });

    // 4. Build Loop (Self-correction)
    let buildSuccess = false;
    let buildError = "";
    const maxAttempts = 3;

    while (buildAttempts < maxAttempts && !buildSuccess) {
      buildAttempts++;
      onProgress({
        event: "build_start",
        message: `Running docker build (Attempt ${buildAttempts}/${maxAttempts})...`,
        attempt: buildAttempts
      });

      // Write Dockerfile to project root
      fs.writeFileSync(path.join(targetDir, "Dockerfile"), dockerfile);

      // Pre-build validation: check that every COPY source path exists in the repo
      // This catches hallucinated files before wasting a docker build attempt
      const copyHallucinationError = validateDockerfileCopyPaths(dockerfile, targetDir);
      if (copyHallucinationError) {
        onProgress({
          event: "build_log",
          message: `[Pre-build Check] COPY path validation failed:\n${copyHallucinationError}\n`
        });
        if (buildAttempts < maxAttempts) {
          onProgress({
            event: "build_fail",
            message: `Pre-build validation failed on attempt ${buildAttempts}. Asking Gemini to fix...`,
            attempt: buildAttempts,
            data: { error: copyHallucinationError }
          });
          onProgress({ event: "repair_start", message: "Asking Gemini to repair Dockerfile (invalid COPY paths)..." });
          const repair = await fixDockerfile(dockerfile, copyHallucinationError, analysis);
          dockerfile = repair.dockerfile;
          onProgress({
            event: "repair_success",
            message: `Gemini fixed explanation: ${repair.explanation}`,
            data: { dockerfile, explanation: repair.explanation }
          });
          continue;
        } else {
          throw new Error(`Dockerfile pre-build validation failed after ${maxAttempts} attempts. ${copyHallucinationError}`);
        }
      }

      // Run docker build
      const buildResult = await dockerBuild(targetDir, tag, (logChunk) => {
        onProgress({ event: "build_log", message: logChunk });
      });

      if (buildResult.success) {
        buildSuccess = true;
        onProgress({ event: "build_success", message: `Docker build succeeded on attempt ${buildAttempts}.` });
      } else {
        buildError = buildResult.error || "Unknown build error";
        onProgress({
          event: "build_fail",
          message: `Docker build failed on attempt ${buildAttempts}. Reasoning about the fix...`,
          attempt: buildAttempts,
          data: { error: buildError }
        });

        if (buildAttempts < maxAttempts) {
          // Ask Gemini to repair the Dockerfile
          onProgress({ event: "repair_start", message: "Asking Gemini to repair Dockerfile..." });
          const repair = await fixDockerfile(dockerfile, buildError, analysis);
          dockerfile = repair.dockerfile;

          // Re-apply the Prisma schema copy patch after repair (Gemini may forget it)
          if (buildMeta.hasPrisma && dockerfile.includes("AS runner")) {
            const hasPrismaCopy = /COPY\s+--from=builder[^\n]*\/prisma/i.test(dockerfile);
            if (!hasPrismaCopy) {
              dockerfile = dockerfile.replace(
                /(COPY\s+--from=builder\s+[^\n]+\/dist[^\n]*)/i,
                "$1\nCOPY --from=builder /app/src/prisma ./src/prisma"
              );
            }
          }

          onProgress({
            event: "repair_success",
            message: `Gemini fixed explanation: ${repair.explanation}`,
            data: { dockerfile, explanation: repair.explanation }
          });
        }
      }
    }

    if (!buildSuccess) {
      throw new Error(`Docker build failed after ${maxAttempts} attempts. Final error: ${buildError}`);
    }

    // 5. Run and verify
    const containerPort = parseExposedPort(dockerfile);
    const hostPort = 9000 + Math.floor(Math.random() * 1000); // Random host port to avoid collisions

    onProgress({
      event: "run_start",
      message: `Verifying built image starts correctly. Port mapping: ${hostPort} -> ${containerPort}...`
    });

    const runResult = await dockerRun(tag, containerName, hostPort, containerPort, (logChunk) => {
      onProgress({ event: "run_log", message: logChunk });
    });

    if (runResult.success) {
      onProgress({ event: "run_success", message: "Container verified! Starts up and runs without errors." });
    } else {
      throw new Error(`Container runtime validation failed: ${runResult.error}`);
    }

    // Clean up container
    await cleanupContainer(containerName);

    // Success response
    return {
      success: true,
      dockerfile,
      dockerCompose,
      detectedStack: analysis.detectedStack,
      buildAttempts
    };
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    onProgress({ event: "error", message: errorMsg });
    
    // Clean up container and leaked image on failure
    await cleanupContainer(containerName);
    await cleanupImage(tag);

    return {
      success: false,
      error: errorMsg,
      buildAttempts
    };
  } finally {
    // Delete cloned workspace directory to keep disk clean (optional but recommended)
    if (targetDir && fs.existsSync(targetDir)) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch (e) {
        console.error(`Error deleting workspace dir ${targetDir}:`, e);
      }
    }
  }
}
