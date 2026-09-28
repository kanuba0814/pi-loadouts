// Locate the globally installed pi package and expose its SDK.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function piPackageDir() {
  if (process.env.PI_PACKAGE_ROOT) return process.env.PI_PACKAGE_ROOT;
  const bin = realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
  // .../pi-coding-agent/dist/bundle/<bin> or .../dist/cli.js
  let dir = path.dirname(bin);
  while (!dir.endsWith("pi-coding-agent") && dir !== "/") dir = path.dirname(dir);
  return dir;
}

export async function loadSdk() {
  return import(pathToFileURL(path.join(piPackageDir(), "dist/index.js")).href);
}

export function piVersion() {
  return execFileSync("pi", ["--version"], { encoding: "utf8" }).trim();
}
