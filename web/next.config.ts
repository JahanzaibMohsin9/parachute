import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  transpilePackages: ["@parachute/sdk"],
  turbopack: {
    root: path.resolve(process.cwd(), ".."),
    resolveAlias: {
      // See src/stubs/jito-types.ts.
      "jito-ts/dist/sdk/block-engine/types": "./src/stubs/jito-types.ts",
    },
  },
};

export default nextConfig;
