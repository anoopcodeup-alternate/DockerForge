# DockerForge — AI-Powered Dockerfile Generator

DockerForge is an agentic AI developer tool that analyzes GitHub codebases, automatically designs production-ready multi-stage Dockerfiles and docker-compose configurations, and runs a self-correction loop by building and testing the container in real-time. If the build fails, the agent intercepts the build log, diagnoses the error, fixes the configuration, and verifies startup.

---

## 🏗️ Architecture

```
                  ┌────────────────────────┐
                  │       Client UI        │
                  │   (SSE Progress Log)   │
                  └───────────┬────────────┘
                              │ POST /api/analyze
                              ▼
                  ┌────────────────────────┐
                  │    Next.js SSE API     │
                  └───────────┬────────────┘
                              │ orchestrates
                              ▼
                  ┌────────────────────────┐
                  │   DockerForge Agent    │
                  └───────────┬────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          ▼                   ▼                   ▼
┌──────────────────┐┌──────────────────┐┌──────────────────┐
│  simple-git      ││  Code Scanner    ││   Gemini LLM     │
│  (Clone Repo)    ││  (File Analyzer) ││   (GenAI API)    │
└──────────────────┘└──────────────────┘└──────────────────┘
                              │                   │
                              ▼                   ▼
                    ┌──────────────────┐   ┌──────────────┐
                    │ Docker CLI Host  │◄──┤  Dockerfile  │
                    │ (Build & Verify) │   └──────────────┘
                    └──────────────────┘
```

1. **GitHub Repository Cloning**: The agent clones the user's public repository to a unique temporary workspace using `simple-git`.
2. **Recursive Code Analysis**: The scanner ignores generic binaries (`node_modules`, `.git`, etc.) and reads key config manifests (such as `package.json`, `requirements.txt`, `go.mod`, etc.) up to 10KB.
3. **AI Code Generation**: The gathered manifest files, project structure, and file lists are sent to Google Gemini (`gemini-2.0-flash`) via the `@google/genai` SDK.
4. **Self-Correction Loop**: 
   - The agent triggers `docker build` using `execa` and monitors logs.
   - If a build error occurs, the log stream is sent back to Gemini along with the original Dockerfile. The AI reasons about the repair, updates the file, and retries (up to 3 times).
5. **Runtime Validation**: The agent runs the container (`docker run`), exposes the container port to a dynamic host port, logs the output, verifies that the application remains running, and terminates the container.
6. **Real-time SSE Streaming**: The entire sequence of steps, raw build progress outputs, container start logs, and final outputs are streamed to the frontend via Server-Sent Events.

---

## 🚀 Getting Started

### Prerequisites
- [Docker](https://www.docker.com/) installed and running.
- A **Gemini API Key** from [Google AI Studio](https://aistudio.google.com/).

### Option 1: Running with Docker (Recommended)

To run DockerForge inside Docker, you must mount the host's Docker socket `/var/run/docker.sock` so the container can execute sibling docker builds.

1. **Build the image**:
   ```bash
   docker build -t dockerforge .
   ```

2. **Run the container**:
   - **On Linux / macOS**:
     ```bash
     docker run -d -p 3000:3000 -v /var/run/docker.sock:/var/run/docker.sock -e GEMINI_API_KEY="your_api_key_here" --name dockerforge-app dockerforge
     ```
   - **On Windows (PowerShell)**:
     ```powershell
     docker run -d -p 3000:3000 -v //var/run/docker.sock:/var/run/docker.sock -e GEMINI_API_KEY="your_api_key_here" --name dockerforge-app dockerforge
     ```

3. Open your browser and go to [http://localhost:3000](http://localhost:3000).

### Option 2: Running Locally for Development

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Set up Environment**:
   Create a `.env.local` file in the `dockerforge` folder:
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   ```

3. **Start the development server**:
   ```bash
   npm run dev
   ```

4. Access the application at [http://localhost:3000](http://localhost:3000).

---

## 🤖 LLM Provider Selection & Rationale

- **Model Used**: `gemini-2.0-flash`
- **Why Gemini?**
  - **Context Window**: Extremely large context window, allowing us to read multiple config files and file trees without truncation issues.
  - **Speed**: Incredibly fast inference speeds, which is critical for making real-time interactive agents responsive.
  - **Code Intelligence**: Excellent code intelligence when writing Docker configuration syntax and resolving platform-specific path dependencies.

---

## ⚠️ Known Limitations & Edge Cases

1. **Docker-in-Docker Socket Dependency**: Running DockerForge within Docker requires mounting the host socket (`docker.sock`). If the socket is unavailable or permissions are restricted, the containerized agent cannot build images.
2. **Private Repositories**: The tool currently only supports cloning public repositories.
3. **Database & Multi-container Startup**: If the repository immediately crashes because it needs an active database (e.g. Postgres, Redis), the container validation step will fail.
4. **Build Manifest Limits**: Only the first 10KB of interesting manifest files is scanned to prevent prompt bloat.
