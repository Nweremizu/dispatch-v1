import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const protoPath = path.resolve("../proto/telemetry.proto");
if (!existsSync(protoPath)) {
  console.log("proto:generate: ../proto/telemetry.proto not found, skipping");
  process.exit(0);
}

mkdirSync(path.resolve("src/proto/generated"), { recursive: true });

const binDir = path.resolve("node_modules/.bin");
const pbjs = path.join(
  binDir,
  process.platform === "win32" ? "pbjs.cmd" : "pbjs"
);
const pbts = path.join(
  binDir,
  process.platform === "win32" ? "pbts.cmd" : "pbts"
);

execFileSync(
  pbjs,
  [
    "-t",
    "static-module",
    "-w",
    "es6",
    "-o",
    "src/proto/generated/telemetry.js",
    protoPath,
  ],
  { stdio: "inherit" }
);

execFileSync(
  pbts,
  [
    "-o",
    "src/proto/generated/telemetry.d.ts",
    "src/proto/generated/telemetry.js",
  ],
  { stdio: "inherit" }
);
