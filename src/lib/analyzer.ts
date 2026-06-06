import fs from "fs";
import path from "path";

export interface CodebaseAnalysis {
  fileTree: string[];
  configFiles: { [filename: string]: string };
  detectedStack: string[];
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
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "pipfile",
  "docker-compose.yml",
  "readme.md",
  "app.py",
  "main.py",
  "server.js",
  "index.js",
  "main.go",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "vite.config.js",
  "vite.config.ts",
  "tsconfig.json",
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

  // Helper: find config file content by matching filename suffix (handles nested paths like "src/package.json")
  function getConfigByName(name: string): string | undefined {
    const lowerName = name.toLowerCase();
    for (const [key, value] of Object.entries(configFiles)) {
      if (key.toLowerCase() === lowerName || key.toLowerCase().endsWith(`/${lowerName}`)) {
        return value;
      }
    }
    return undefined;
  }

  // Simple stack detection rules for metadata logging
  const pkgJson = getConfigByName("package.json");
  if (pkgJson) {
    detectedStack.push("Node.js");
    if (pkgJson.includes('"next"')) detectedStack.push("Next.js");
    if (pkgJson.includes('"react"')) detectedStack.push("React");
    if (pkgJson.includes('"express"')) detectedStack.push("Express.js");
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

  if (detectedStack.length === 0) {
    detectedStack.push("Unknown / Generic");
  }

  return {
    fileTree,
    configFiles,
    detectedStack,
  };
}