import fs from "fs";
import path from "path";

export interface CodebaseAnalysis {
  fileTree: string[];
  configFiles: { [filename: string]: string };
  detectedStack: string[];
  buildMeta: BuildMeta;
}

export interface BuildMeta {
  hasNx: boolean;
  hasPrisma: boolean;
  nxBuildOutput?: string;    // e.g. "dist/api"
  nxMainEntry?: string;      // e.g. "dist/api/main.js"
  nxBuildTarget?: string;    // e.g. "nx build api" or "nx build"
  hasExistingDockerfile: boolean;
  databases: string[];       // e.g. ["postgresql", "mongodb", "redis"]
  exposedPort: number;
}

// Directories we should absolutely ignore when scanning
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "venv",
  ".venv",
  "env",
  ".env",
  "target",
  "bin",
  "obj",
  "__pycache__",
]);

// Config files whose contents are extremely valuable for Dockerfile generation
const INTERESTING_FILES = new Set([
  "package.json",
  "requirements.txt",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "cargo.toml",
  "composer.json",
  "gemfile",
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "pipfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "readme.md",
  ".env.example",
  ".env.sample",
  "ecosystem.config.json",
  "ecosystem.config.js",
  // Nx monorepo
  "project.json",
  "nx.json",
  // Prisma ORM
  "schema.prisma",
  // Entrypoint scripts (only read if they actually exist)
  "docker-entrypoint.sh",
  "entrypoint.sh",
  "start.sh",
  // Common app entrypoints
  "app.py",
  "main.py",
  "server.js",
  "index.js",
  "main.go",
  "main.ts",
  "index.ts",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "vite.config.js",
  "vite.config.ts",
  "tsconfig.json",
  "tsconfig.app.json",
]);

export async function analyzeRepo(repoPath: string): Promise<CodebaseAnalysis> {
  const fileTree: string[] = [];
  const configFiles: { [filename: string]: string } = {};
  const detectedStack: string[] = [];

  function scanDir(dir: string, relativePath: string = "") {
    const items = fs.readdirSync(dir);

    for (const item of items) {
      if (IGNORED_DIRS.has(item)) continue;

      const fullPath = path.join(dir, item);
      const relPath = relativePath ? `${relativePath}/${item}` : item;
      const stat = fs.statSync(fullPath);

      if (stat.isDirectory()) {
        // Limit tree depth/length to prevent bloat
        if (fileTree.length < 200) {
          scanDir(fullPath, relPath);
        }
      } else {
        fileTree.push(relPath);

        const lowerItem = item.toLowerCase();
        if (INTERESTING_FILES.has(lowerItem)) {
          try {
            // Read first 10KB of file content to keep it reasonable
            const content = fs.readFileSync(fullPath, "utf-8");
            configFiles[relPath] = content.substring(0, 10000);
          } catch (e) {
            console.error(`Error reading config file ${relPath}:`, e);
          }
        }
      }
    }
  }

  scanDir(repoPath);

  // Helper: find config file content by matching filename suffix
  function getConfigByName(name: string): string | undefined {
    const lowerName = name.toLowerCase();
    for (const [key, value] of Object.entries(configFiles)) {
      if (key.toLowerCase() === lowerName || key.toLowerCase().endsWith(`/${lowerName}`)) {
        return value;
      }
    }
    return undefined;
  }

  function fileExists(name: string): boolean {
    const lowerName = name.toLowerCase();
    return fileTree.some(f => f.toLowerCase() === lowerName || f.toLowerCase().endsWith(`/${lowerName}`));
  }

  // ── Stack Detection ──────────────────────────────────────────────
  const pkgJson = getConfigByName("package.json");
  const pkgJsonParsed = (() => { try { return pkgJson ? JSON.parse(pkgJson) : null; } catch { return null; } })();
  const allDeps = JSON.stringify(pkgJsonParsed ? { ...pkgJsonParsed.dependencies, ...pkgJsonParsed.devDependencies } : {});

  if (pkgJson) {
    detectedStack.push("Node.js");
    if (pkgJson.includes('"next"')) detectedStack.push("Next.js");
    if (pkgJson.includes('"react"')) detectedStack.push("React");
    if (pkgJson.includes('"express"')) detectedStack.push("Express.js");
    if (allDeps.includes('"typescript"') || fileExists("tsconfig.json") || fileTree.some(f => f.endsWith(".ts"))) detectedStack.push("TypeScript");
    if (allDeps.includes('@prisma/client') || allDeps.includes('"prisma"')) detectedStack.push("Prisma ORM");
    if (allDeps.includes('"nx"') || allDeps.includes('@nx/') || fileExists("nx.json") || fileExists("project.json")) detectedStack.push("Nx Monorepo");
  }
  if (getConfigByName("requirements.txt") || getConfigByName("pipfile") || getConfigByName("poetry.lock") || fileTree.some(f => f.endsWith(".py"))) {
    detectedStack.push("Python");
  }
  if (getConfigByName("go.mod") || fileTree.some(f => f.endsWith(".go"))) {
    detectedStack.push("Go");
  }
  if (getConfigByName("pom.xml") || getConfigByName("build.gradle")) {
    detectedStack.push("Java");
  }
  if (fileTree.some(f => f.toLowerCase().endsWith("cargo.toml"))) {
    detectedStack.push("Rust");
  }
  if (detectedStack.length === 0) detectedStack.push("Unknown / Generic");

  // ── Build Metadata ───────────────────────────────────────────────
  // Detect Nx build output path and entrypoint from project.json.
  // Strategy: try configFiles first, then read directly from disk,
  // then scan all project.json files for one that has a build target.
  let nxBuildOutput: string | undefined;
  let nxMainEntry: string | undefined;
  let nxBuildTarget: string | undefined;

  function tryParseProjectJson(raw: string | undefined): { name: string; outputPath: string; main: string } | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      const name = parsed?.name || "api";
      const build = parsed?.targets?.build;
      if (!build) return null;
      const outputPath = build?.options?.outputPath || `dist/${name}`;
      const main = build?.options?.main || "src/main.ts";
      return { name, outputPath, main };
    } catch {
      return null;
    }
  }

  // 1. Try from already-indexed configFiles (might have found wrong one, so try all)
  const allProjectJsonEntries = Object.entries(configFiles).filter(([k]) =>
    k.toLowerCase() === "project.json" || k.toLowerCase().endsWith("/project.json")
  );

  let projectInfo: { name: string; outputPath: string; main: string } | null = null;

  for (const [, content] of allProjectJsonEntries) {
    const info = tryParseProjectJson(content);
    if (info) { projectInfo = info; break; }
  }

  // 2. Fallback: read root project.json directly from disk
  if (!projectInfo) {
    const rootProjectJsonPath = path.join(repoPath, "project.json");
    try {
      if (fs.existsSync(rootProjectJsonPath)) {
        const raw = fs.readFileSync(rootProjectJsonPath, "utf-8");
        projectInfo = tryParseProjectJson(raw);
      }
    } catch (e) {
      console.error("[Analyzer] Failed to read root project.json:", e);
    }
  }

  // 3. Fallback: scan for any project.json with a build target
  if (!projectInfo) {
    const candidates = fileTree.filter(f => f.toLowerCase().endsWith("project.json"));
    for (const candidate of candidates) {
      try {
        const raw = fs.readFileSync(path.join(repoPath, candidate), "utf-8");
        const info = tryParseProjectJson(raw);
        if (info) { projectInfo = info; break; }
      } catch { /* skip */ }
    }
  }

  if (projectInfo) {
    nxBuildOutput = projectInfo.outputPath;
    const mainFile = path.basename(projectInfo.main).replace(/\.ts$/, ".js");
    nxMainEntry = `${nxBuildOutput}/${mainFile}`;
    nxBuildTarget = `npx nx build ${projectInfo.name}`;
    console.log(`[Analyzer] Nx detected: build=${nxBuildTarget}, entry=${nxMainEntry}`);
  } else if (detectedStack.includes("Nx Monorepo")) {
    // Last-resort defaults for Nx repos where project.json couldn't be parsed
    nxBuildOutput = "dist/api";
    nxMainEntry = "dist/api/main.js";
    nxBuildTarget = "npx nx build";
    console.warn("[Analyzer] Nx detected but project.json parse failed — using defaults");
  }

  // Detect databases from prisma schema, env examples, and deps
  const databases: string[] = [];
  const prismaSchema = getConfigByName("schema.prisma");
  const envExample = getConfigByName(".env.example") || getConfigByName(".env.sample") || "";
  const allText = `${allDeps} ${envExample} ${prismaSchema || ""}`;

  if (/postgresql|postgres|pg\b/i.test(allText)) databases.push("postgresql");
  if (/mongodb|mongoose|MONGO/i.test(allText)) databases.push("mongodb");
  if (/\bredis\b|REDIS_URL/i.test(allText)) databases.push("redis");
  if (/mysql/i.test(allText)) databases.push("mysql");

  // Detect exposed port
  const portMatch = envExample.match(/PORT\s*=\s*(\d+)/) ||
    (pkgJson || "").match(/PORT[":\s]+([0-9]{4,5})/);
  const exposedPort = portMatch ? parseInt(portMatch[1]) : 3000;

  const hasNx = detectedStack.includes("Nx Monorepo");
  const hasPrisma = detectedStack.includes("Prisma ORM");
  const hasExistingDockerfile = fileExists("Dockerfile") || fileExists("dockerfile");

  const buildMeta: BuildMeta = {
    hasNx,
    hasPrisma,
    nxBuildOutput,
    nxMainEntry,
    nxBuildTarget,
    hasExistingDockerfile,
    databases,
    exposedPort,
  };

  return {
    fileTree,
    configFiles,
    detectedStack,
    buildMeta,
  };
}