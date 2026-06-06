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
    onProgress({
      event: "analyze_success",
      message: `Analysis completed. Detected stack: ${analysis.detectedStack.join(", ")}`,
      data: { detectedStack: analysis.detectedStack, fileTreeLength: analysis.fileTree.length }
    });

    // 3. Generate initial Dockerfile
    onProgress({ event: "generate_start", message: "Asking Gemini to generate Dockerfile & docker-compose.yml..." });
    const generatedResult = await generateDockerfile(analysis);
    let dockerfile = generatedResult.dockerfile;
    const dockerCompose = generatedResult.dockerCompose;

    if (!dockerfile) {
      throw new Error("Gemini failed to generate a valid Dockerfile.");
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
