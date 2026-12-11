import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  // next dev writes an AGENTS.md otherwise.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // `ADX_EXPORT=1 next build` writes a static site to out/ for the public
  // server (deploy/push-web.sh): plain files that Caddy serves, no Node.
  ...(process.env.ADX_EXPORT ? { output: "export" as const } : {}),
};

export default config;
