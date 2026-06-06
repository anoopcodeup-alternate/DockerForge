import simpleGit from "simple-git";
import path from "path";
import fs from "fs";

export async function cloneRepo(repoUrl: string): Promise<string> {
  // Extract repository name
  const repoName = repoUrl.split("/").pop()?.replace(".git", "") || "repo";
  const uniqueId = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  const targetDir = path.join(
    process.cwd(),
    "workspace",
    `${repoName}-${uniqueId}`
  );

  // Ensure workspace directory exists
  const workspaceDir = path.join(process.cwd(), "workspace");
  if (!fs.existsSync(workspaceDir)) {
    fs.mkdirSync(workspaceDir, { recursive: true });
  }

  const git = simpleGit();
  await git.clone(repoUrl, targetDir);

  return targetDir;
}