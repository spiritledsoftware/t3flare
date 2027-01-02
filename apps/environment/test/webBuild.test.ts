// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { webBuildMatches } from "../scripts/lib/webBuild.ts";

it("reuses the web client only for the Server version in the scripts its index loads", () => {
  using web = fs.mkdtempDisposableSync(join(tmpdir(), "t3flare-web-"));
  expect(webBuildMatches(web.path, "0.1.17")).toBe(false);
  fs.mkdirSync(join(web.path, "assets"));
  fs.writeFileSync(
    join(web.path, "index.html"),
    '<script type="module" src="/assets/main.js"></script><link rel="modulepreload" href="/assets/version.js">',
  );
  fs.writeFileSync(join(web.path, "assets/main.js"), 'import "./version.js"');
  fs.writeFileSync(join(web.path, "assets/unused.js"), 'const stale = "0.1.17"');
  expect(webBuildMatches(web.path, "0.1.17")).toBe(false);
  fs.writeFileSync(join(web.path, "assets/version.js"), "const version = `0.1.17-nightly.20261201.1`");
  expect(webBuildMatches(web.path, "0.1.17")).toBe(false);
  expect(webBuildMatches(web.path, "0.1.17-nightly.20261201.1")).toBe(true);
  fs.writeFileSync(join(web.path, "assets/version.js"), 'const version = "0.1.17"');
  expect(webBuildMatches(web.path, "0.1.17")).toBe(true);
});
