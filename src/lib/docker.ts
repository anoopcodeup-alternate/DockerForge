import { execa } from "execa";

export async function dockerBuild(
  cwd: string,
  tag: string,
  onLog: (data: string) => void
): Promise<{ success: boolean; error?: string }> {
  try {
    onLog(`\n[DockerForge] Starting docker build for tag: ${tag}...\n`);
    
    // Spawn the build process
    const child = execa("docker", ["build", "-t", tag, "."], {
      cwd,
      all: true,
      env: { FORCE_COLOR: "1" },
    });

    // Stream logs in real-time
    child.all?.on("data", (chunk) => {
      onLog(chunk.toString());
    });

    await child;
    onLog(`\n[DockerForge] Docker build succeeded!\n`);
    return { success: true };
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? (error as NodeJS.ErrnoException & { all?: string }).all || error.message : String(error);
    onLog(`\n[DockerForge] Docker build failed:\n${errorMsg}\n`);
    return { success: false, error: errorMsg };
  }
}

export async function dockerRun(
  tag: string,
  containerName: string,
  hostPort: number,
  containerPort: number,
  onLog: (data: string) => void
): Promise<{ success: boolean; containerId?: string; error?: string }> {
  try {
    onLog(`\n[DockerForge] Starting container run: ${containerName} (port mapping ${hostPort}:${containerPort})...\n`);
    
    // Remove existing container with same name if any
    try {
      await execa("docker", ["rm", "-f", containerName]);
    } catch {}

    // Run container in detached mode
    const runResult = await execa("docker", [
      "run",
      "-d",
      "-p",
      `${hostPort}:${containerPort}`,
      "--name",
      containerName,
      tag,
    ]);

    const containerId = runResult.stdout.trim();
    onLog(`[DockerForge] Container started successfully. ID: ${containerId.substring(0, 12)}\n`);

    // Wait 5 seconds to verify it doesn't immediately crash, and pull logs
    onLog(`[DockerForge] Waiting 5 seconds to verify container stability...\n`);
    await new Promise((resolve) => setTimeout(resolve, 5000));

    // Check if the container is still running
    const inspectResult = await execa("docker", ["inspect", "-f", "{{.State.Running}}", containerName]);
    const isRunning = inspectResult.stdout.trim() === "true";

    // Grab container logs
    const logsResult = await execa("docker", ["logs", containerName]);
    onLog(`\n--- CONTAINER LOGS START ---\n${logsResult.stdout}${logsResult.stderr}\n--- CONTAINER LOGS END ---\n`);

    if (isRunning) {
      onLog(`[DockerForge] Container verified as RUNNING.\n`);
      return { success: true, containerId };
    } else {
      onLog(`[DockerForge] Container CRASHED shortly after startup.\n`);
      return { success: false, error: `Container exited with logs: ${logsResult.stdout.substring(0, 500)}` };
    }
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    onLog(`\n[DockerForge] Docker run failed:\n${errorMsg}\n`);
    return { success: false, error: errorMsg };
  }
}

export async function cleanupContainer(containerName: string): Promise<void> {
  try {
    await execa("docker", ["rm", "-f", containerName]);
  } catch (e) {
    console.error(`Cleanup container error for ${containerName}:`, e);
  }
}

export async function cleanupImage(tag: string): Promise<void> {
  try {
    await execa("docker", ["rmi", "-f", tag]);
  } catch (e) {
    console.error(`Cleanup image error for ${tag}:`, e);
  }
}
