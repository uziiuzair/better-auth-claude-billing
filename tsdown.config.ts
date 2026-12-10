import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    client: "src/client.ts",
    "anthropic-client": "src/anthropic-client.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  fixedExtension: false,
  tsconfig: "tsconfig.build.json",
});
