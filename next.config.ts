import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Produces a self-contained .next/standalone output for Docker deployment.
  // This allows the final image to run with just `node server.js` without
  // needing the full node_modules directory, significantly reducing image size.
  output: "standalone",
};

export default nextConfig;
