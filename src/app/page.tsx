"use client";

import React, { useState, useEffect, useRef } from "react";

interface Step {
  id: string;
  label: string;
  status: "idle" | "running" | "success" | "error";
  description: string;
}

const INITIAL_STEPS: Step[] = [
  { id: "clone", label: "Clone Repository", status: "idle", description: "Cloning GitHub repo to workspace" },
  { id: "analyze", label: "Analyze Codebase", status: "idle", description: "Scanning files and dependencies" },
  { id: "generate", label: "AI Dockerfile Generation", status: "idle", description: "Gemini designing build structure" },
  { id: "build", label: "Docker Build Verification", status: "idle", description: "Building image with self-correction loop" },
  { id: "run", label: "Container Startup Verification", status: "idle", description: "Running container and checking health" },
];

export default function DockerForgeApp() {
  const [repoUrl, setRepoUrl] = useState("");
  const [status, setStatus] = useState<"idle" | "running" | "success" | "failed">("idle");
  const [steps, setSteps] = useState<Step[]>(INITIAL_STEPS);
  const [terminalLogs, setTerminalLogs] = useState<string[]>([]);
  const [dockerfile, setDockerfile] = useState<string>("");
  const [dockerCompose, setDockerCompose] = useState<string>("");
  const [detectedStack, setDetectedStack] = useState<string[]>([]);
  const [buildAttempts, setBuildAttempts] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [activeTab, setActiveTab] = useState<"dockerfile" | "compose">("dockerfile");
  const [copied, setCopied] = useState(false);

  const logsEndRef = useRef<HTMLDivElement>(null);

  // Auto scroll terminal logs to bottom
  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [terminalLogs]);

  const updateStepStatus = (id: string, status: Step["status"], description?: string) => {
    setSteps((prev) =>
      prev.map((step) =>
        step.id === id
          ? { ...step, status, ...(description ? { description } : {}) }
          : step
      )
    );
  };

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy text: ", err);
    }
  };

  const startGeneration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoUrl.trim()) return;

    // Reset State
    setStatus("running");
    setSteps(INITIAL_STEPS.map((s) => ({ ...s, status: "idle" })));
    setTerminalLogs(["[System] Initializing connection to DockerForge agent...\n"]);
    setDockerfile("");
    setDockerCompose("");
    setDetectedStack([]);
    setBuildAttempts(0);
    setErrorMsg("");

    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ repoUrl }),
      });

      if (!response.ok) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      if (!response.body) {
        throw new Error("ReadableStream is not supported by this server/browser");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      updateStepStatus("clone", "running");

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n\n");
        // Keep the last partial line in buffer
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.trim()) continue;

          // Parse SSE Event lines: event: progress \n data: {...}
          const eventMatch = line.match(/^event:\s*(\w+)/m);
          const dataMatch = line.match(/^data:\s*([\s\S]+)$/m);

          if (!eventMatch || !dataMatch) continue;

          const eventType = eventMatch[1];
          const data = JSON.parse(dataMatch[1]);

          if (eventType === "progress") {
            const { event, message, attempt, data: eventData } = data;

            // Handle Agent Progress Events
            switch (event) {
              case "clone_start":
                updateStepStatus("clone", "running");
                setTerminalLogs((prev) => [...prev, `[Git] ${message}`]);
                break;
              case "clone_success":
                updateStepStatus("clone", "success");
                setTerminalLogs((prev) => [...prev, `[Git] ${message}`]);
                updateStepStatus("analyze", "running");
                break;
              case "analyze_start":
                setTerminalLogs((prev) => [...prev, `[Analyzer] ${message}`]);
                break;
              case "analyze_success":
                updateStepStatus("analyze", "success", `Detected stack: ${eventData.detectedStack.join(", ")}`);
                setDetectedStack(eventData.detectedStack);
                setTerminalLogs((prev) => [...prev, `[Analyzer] ${message}`]);
                updateStepStatus("generate", "running");
                break;
              case "generate_start":
                setTerminalLogs((prev) => [...prev, `[AI Generator] ${message}`]);
                break;
              case "generate_success":
                updateStepStatus("generate", "success");
                if (eventData.dockerfile) setDockerfile(eventData.dockerfile);
                if (eventData.dockerCompose) setDockerCompose(eventData.dockerCompose);
                setTerminalLogs((prev) => [...prev, `[AI Generator] ${message}`]);
                updateStepStatus("build", "running");
                break;
              case "build_start":
                updateStepStatus("build", "running", `Building image (Attempt ${attempt}/3)`);
                setTerminalLogs((prev) => [...prev, `\n--- BUILD ATTEMPT ${attempt} START ---`]);
                break;
              case "build_log":
                // Append output chunks directly
                setTerminalLogs((prev) => {
                  const lastIndex = prev.length - 1;
                  if (lastIndex >= 0 && !prev[lastIndex].endsWith("\n")) {
                    return [...prev.slice(0, lastIndex), prev[lastIndex] + message];
                  }
                  return [...prev, message];
                });
                break;
              case "build_success":
                updateStepStatus("build", "success");
                setTerminalLogs((prev) => [...prev, `\n[System] ${message}`]);
                updateStepStatus("run", "running");
                break;
              case "build_fail":
                setTerminalLogs((prev) => [...prev, `\n[System] ${message}`]);
                break;
              case "repair_start":
                setTerminalLogs((prev) => [...prev, `[AI Repair] ${message}`]);
                break;
              case "repair_success":
                setTerminalLogs((prev) => [
                  ...prev,
                  `[AI Repair] Suggested fix:\n${eventData.explanation}\nUpdating Dockerfile and retrying...`
                ]);
                if (eventData.dockerfile) setDockerfile(eventData.dockerfile);
                break;
              case "run_start":
                setTerminalLogs((prev) => [...prev, `[Verification] ${message}`]);
                break;
              case "run_log":
                setTerminalLogs((prev) => {
                  const lastIndex = prev.length - 1;
                  if (lastIndex >= 0 && !prev[lastIndex].endsWith("\n")) {
                    return [...prev.slice(0, lastIndex), prev[lastIndex] + message];
                  }
                  return [...prev, message];
                });
                break;
              case "run_success":
                updateStepStatus("run", "success", "Container verified ✓");
                setTerminalLogs((prev) => [...prev, `[Verification] ${message}`]);
                break;
              case "error":
                setTerminalLogs((prev) => [...prev, `[Error] ${message}`]);
                break;
            }
          } else if (eventType === "complete") {
            const { success, dockerfile, dockerCompose, error, buildAttempts, detectedStack } = data;
            setBuildAttempts(buildAttempts);
            if (detectedStack) setDetectedStack(detectedStack);
            if (dockerfile) setDockerfile(dockerfile);
            if (dockerCompose) setDockerCompose(dockerCompose);

            if (success) {
              setStatus("success");
              // Mark all remaining steps success
              setSteps((prev) => prev.map((s) => ({ ...s, status: s.status === "idle" ? "success" : s.status })));
            } else {
              setStatus("failed");
              setErrorMsg(error || "An unknown error occurred during validation.");
              // Mark active step as error
              setSteps((prev) =>
                prev.map((s) => (s.status === "running" ? { ...s, status: "error" } : s))
              );
            }
          } else if (eventType === "error") {
            setStatus("failed");
            setErrorMsg(data.message || "An error occurred.");
            setSteps((prev) =>
              prev.map((s) => (s.status === "running" ? { ...s, status: "error" } : s))
            );
          }
        }
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error("Error running DockerForge agent:", err);
      setStatus("failed");
      setErrorMsg(errMsg);
      setTerminalLogs((prev) => [...prev, `\n[Fatal Error] ${errMsg}`]);
      setSteps((prev) =>
        prev.map((s) => (s.status === "running" ? { ...s, status: "error" } : s))
      );
    }
  };

  const loadExample = (url: string) => {
    setRepoUrl(url);
  };

  return (
    <div className="flex-1 bg-zinc-950 text-zinc-100 flex flex-col font-sans selection:bg-teal-500/30">
      {/* Header */}
      <header className="border-b border-zinc-800 bg-zinc-900/60 backdrop-blur-md sticky top-0 z-50 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl bg-gradient-to-tr from-teal-400 to-indigo-600 flex items-center justify-center shadow-lg shadow-teal-500/20">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z" />
            </svg>
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight bg-gradient-to-r from-white via-zinc-200 to-zinc-400 bg-clip-text text-transparent">
              DockerForge
            </h1>
            <p className="text-[10px] text-zinc-500 font-mono">AGENTIC DOCKER ENGINE v1.0.0</p>
          </div>
        </div>
        <div className="flex items-center gap-4 text-sm">
          <span className="flex items-center gap-1.5 text-zinc-400 bg-zinc-800/50 px-3 py-1 rounded-full border border-zinc-700/50">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
          Gemini 2.0 Flash
          </span>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 md:px-8 py-8 flex flex-col gap-8">
        
        {/* Intro & URL Input Form */}
        <section className="bg-zinc-900/40 border border-zinc-800/80 rounded-2xl p-6 md:p-8 backdrop-blur-xl relative overflow-hidden shadow-2xl">
          <div className="absolute top-0 right-0 w-96 h-96 bg-teal-500/10 rounded-full blur-[100px] pointer-events-none"></div>
          <div className="absolute bottom-0 left-0 w-96 h-96 bg-indigo-500/5 rounded-full blur-[100px] pointer-events-none"></div>

          <div className="max-w-2xl">
            <h2 className="text-3xl font-extrabold tracking-tight text-white mb-2">
              Generate & Verify Working Dockerfiles
            </h2>
            <p className="text-zinc-400 text-base mb-6">
              Enter any public GitHub repository. Our agentic loop scans the code, generates the correct configurations, and tests building and running the container locally. If it fails, the agent self-corrects dynamically.
            </p>
          </div>

          <form onSubmit={startGeneration} className="flex flex-col md:flex-row gap-4 items-stretch max-w-3xl">
            <div className="relative flex-1">
              <input
                type="url"
                required
                placeholder="https://github.com/username/repository"
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                disabled={status === "running"}
                className="w-full h-14 pl-4 pr-4 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-teal-500/50 focus:ring-2 focus:ring-teal-500/15 outline-none transition-all placeholder:text-zinc-600 text-zinc-100 text-base"
              />
            </div>
            <button
              type="submit"
              disabled={status === "running"}
              className="h-14 px-8 rounded-xl bg-gradient-to-r from-teal-500 to-indigo-600 hover:from-teal-400 hover:to-indigo-500 disabled:from-zinc-800 disabled:to-zinc-800 disabled:text-zinc-600 font-semibold shadow-lg shadow-teal-500/20 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
            >
              {status === "running" ? (
                <>
                  <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-white" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  Forging...
                </>
              ) : (
                <>
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
                  </svg>
                  Forge Dockerfile
                </>
              )}
            </button>
          </form>

          <div className="mt-4 flex items-center gap-2 flex-wrap">
            <span className="text-xs text-zinc-500">Quick Test:</span>
            <button
              type="button"
              onClick={() => loadExample("https://github.com/expressjs/express")}
              className="text-xs bg-zinc-800/40 hover:bg-zinc-800 hover:text-white border border-zinc-850 px-2.5 py-1 rounded-md transition"
            >
              Express.js Server
            </button>
            <button
              type="button"
              onClick={() => loadExample("https://github.com/pallets/flask")}
              className="text-xs bg-zinc-800/40 hover:bg-zinc-800 hover:text-white border border-zinc-850 px-2.5 py-1 rounded-md transition"
            >
              Python Flask
            </button>
            <button
              type="button"
              onClick={() => loadExample("https://github.com/gin-gonic/gin")}
              className="text-xs bg-zinc-800/40 hover:bg-zinc-800 hover:text-white border border-zinc-850 px-2.5 py-1 rounded-md transition"
            >
              Go Gin Framework
            </button>
            <button
              type="button"
              onClick={() => loadExample("https://github.com/hagopj13/node-express-boilerplate")}
              className="text-xs bg-zinc-800/40 hover:bg-zinc-800 hover:text-white border border-zinc-850 px-2.5 py-1 rounded-md transition"
            >
              Node Express Boilerplate
            </button>
          </div>
        </section>

        {/* Dashboard Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          
          {/* Left Panel: Step tracker & Status */}
          <section className="bg-zinc-900/30 border border-zinc-850 rounded-2xl p-6 flex flex-col gap-6 backdrop-blur-xl">
            <div className="flex items-center justify-between border-b border-zinc-850 pb-4">
              <h3 className="font-semibold text-lg text-white">Agent Steps</h3>
              {status === "running" && (
                <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-teal-500/10 text-teal-400 border border-teal-500/20 uppercase tracking-widest animate-pulse">
                  Active
                </span>
              )}
            </div>

            <div className="flex flex-col gap-5 flex-1 justify-center">
              {steps.map((step, idx) => {
                const isIdle = step.status === "idle";
                const isRunning = step.status === "running";
                const isSuccess = step.status === "success";
                const isError = step.status === "error";

                return (
                  <div key={step.id} className={`flex gap-4 items-start transition-opacity duration-300 ${isIdle ? "opacity-45" : "opacity-100"}`}>
                    <div className="flex flex-col items-center">
                      <div className={`h-8 w-8 rounded-full flex items-center justify-center border font-mono text-xs transition-all ${
                        isSuccess ? "bg-emerald-500/10 border-emerald-500 text-emerald-400" :
                        isError ? "bg-rose-500/10 border-rose-500 text-rose-400" :
                        isRunning ? "bg-teal-500/10 border-teal-500 text-teal-400 shadow-lg shadow-teal-500/20 animate-pulse" :
                        "bg-zinc-900 border-zinc-800 text-zinc-500"
                      }`}>
                        {isSuccess ? (
                          <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                          </svg>
                        ) : isError ? (
                          <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                          </svg>
                        ) : (
                          <span>0{idx + 1}</span>
                        )}
                      </div>
                      {idx < steps.length - 1 && (
                        <div className={`w-[1px] h-8 bg-zinc-800 my-1 ${isSuccess ? "bg-emerald-500/50" : ""}`} />
                      )}
                    </div>
                    <div>
                      <h4 className={`font-semibold text-sm ${isSuccess ? "text-zinc-200" : isRunning ? "text-teal-400" : isError ? "text-rose-400" : "text-zinc-500"}`}>
                        {step.label}
                      </h4>
                      <p className="text-xs text-zinc-500 mt-0.5">{step.description}</p>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Run summary / status card */}
            {status !== "idle" && (
              <div className={`p-4 rounded-xl border mt-auto ${
                status === "success" ? "bg-emerald-500/5 border-emerald-500/20 text-emerald-400" :
                status === "failed" ? "bg-rose-500/5 border-rose-500/20 text-rose-400" :
                "bg-zinc-900/50 border-zinc-800 text-zinc-400"
              }`}>
                <h4 className="font-bold text-xs uppercase tracking-wider mb-1">
                  Status: {status}
                </h4>
                {status === "success" ? (
                  <p className="text-xs text-zinc-300">
                    Dockerfile verified and successfully built in {buildAttempts} attempt{buildAttempts !== 1 ? "s" : ""}. Tech stack: {detectedStack.join(", ")}.
                  </p>
                ) : status === "failed" ? (
                  <p className="text-xs text-zinc-300 truncate-2-lines">
                    {errorMsg || "Process aborted."}
                  </p>
                ) : (
                  <div className="flex items-center gap-2 text-xs">
                    <span className="h-1.5 w-1.5 rounded-full bg-teal-400 animate-ping"></span>
                    Executing forge run cycle...
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Right Panel (Terminal log display + Output Code Viewer) */}
          <section className="lg:col-span-2 flex flex-col gap-6">
            
            {/* Terminal logs */}
            <div className="flex-1 bg-zinc-950 border border-zinc-850 rounded-2xl flex flex-col min-h-[300px] max-h-[350px] shadow-inner overflow-hidden font-mono text-xs">
              <div className="bg-zinc-900 px-4 py-2 border-b border-zinc-850 flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full bg-rose-500/80"></span>
                  <span className="h-3 w-3 rounded-full bg-amber-500/80"></span>
                  <span className="h-3 w-3 rounded-full bg-emerald-500/80"></span>
                  <span className="text-[10px] text-zinc-500 font-bold ml-2">TERMINAL LOGS</span>
                </div>
                <button
                  type="button"
                  onClick={() => setTerminalLogs([])}
                  className="text-[10px] text-zinc-500 hover:text-zinc-300"
                >
                  Clear Console
                </button>
              </div>
              <div className="p-4 overflow-y-auto flex-1 flex flex-col gap-1 text-zinc-300 whitespace-pre-wrap select-text selection:bg-teal-500/40">
                {terminalLogs.length === 0 ? (
                  <span className="text-zinc-600 italic">Terminal waiting for repository URL...</span>
                ) : (
                  terminalLogs.map((log, index) => (
                    <span key={index}>{log}</span>
                  ))
                )}
                <div ref={logsEndRef} />
              </div>
            </div>

            {/* Generated Code Files (Dockerfile / Compose) */}
            {dockerfile && (
              <div className="bg-zinc-900/40 border border-zinc-850 rounded-2xl overflow-hidden flex flex-col flex-1 shadow-2xl">
                <div className="bg-zinc-900 border-b border-zinc-850 px-4 py-2 flex items-center justify-between">
                  <div className="flex gap-2">
                    <button
                      onClick={() => setActiveTab("dockerfile")}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                        activeTab === "dockerfile"
                          ? "bg-zinc-800 text-white border border-zinc-700"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      Dockerfile
                    </button>
                    {dockerCompose && (
                      <button
                        onClick={() => setActiveTab("compose")}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                          activeTab === "compose"
                            ? "bg-zinc-800 text-white border border-zinc-700"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        docker-compose.yml
                      </button>
                    )}
                  </div>

                  <div className="flex gap-2">
                    <button
                      onClick={() => handleCopy(activeTab === "dockerfile" ? dockerfile : dockerCompose || "")}
                      className="px-3 py-1.5 rounded-lg bg-zinc-800/80 hover:bg-zinc-800 text-zinc-300 text-xs flex items-center gap-1 border border-zinc-700 transition"
                    >
                      {copied ? (
                        <>
                          <svg xmlns="http://www.w3.org/2000/svg" className="h-3.5 w-3.5 text-emerald-400" viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                          </svg>
                          Copied!
                        </>
                      ) : (
                        <>
                          <svg xmlns="http://www.w3.org/2000/svg" className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3" />
                          </svg>
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div className="p-5 overflow-auto max-h-[400px] bg-zinc-950/80 font-mono text-sm leading-relaxed text-zinc-300">
                  <pre className="whitespace-pre">
                    {activeTab === "dockerfile" ? dockerfile : dockerCompose}
                  </pre>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t border-zinc-900 bg-zinc-950 py-6 text-center text-xs text-zinc-600">
        <p>© 2026 DockerForge. Build & Verify container images in real-time.</p>
      </footer>
    </div>
  );
}
