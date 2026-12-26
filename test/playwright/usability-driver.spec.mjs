import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import * as playwright from "@playwright/test";

import { openUsabilityTester } from "../../scripts/loop/usability-driver.mjs";
import { launchWebkit } from "../../scripts/loop/ui-review-capture.mjs";
import { startFixtureServer, stopFixtureServer } from "./harness/webkit-smoke-harness.mjs";

const { test, expect } = playwright;

function makeApp() {
  return createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(302, { location: "/home" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html", "content-security-policy": "default-src 'self'" });
    res.end(`<!doctype html><title>home</title><main><h1>Home</h1><label>File <input id="file" type="file"></label></main>`);
  });
}

test("a tester follows an app redirect, keeps its profile and captures viewport states", async ({}, testInfo) => {
  const worktreePath = testInfo.outputPath("worktree");
  mkdirSync(worktreePath, { recursive: true });
  const upload = testInfo.outputPath("note.txt");
  writeFileSync(upload, "note");
  const { server, url } = await startFixtureServer(makeApp);
  const input = {
    provisionResult: { ok: true, worktreePath, boot: { ready: true, readyUrl: url } },
    startUrl: `${url}/`,
    viewport: { width: 390, height: 844 },
    outputDir: testInfo.outputPath("artifacts"),
    stubMedia: true,
  };
  const launch = (options) => launchWebkit({ ...options, importPlaywright: () => playwright });
  try {
    const tester = await openUsabilityTester(input, { launch });
    expect(tester.page.url()).toBe(`${url}/home`);
    await tester.page.evaluate(() => localStorage.setItem("tester", "kept"));
    await tester.pickFiles("#file", upload);
    expect(await tester.page.evaluate(() => document.querySelector("#file").files[0].name)).toBe("note.txt");
    expect(await tester.page.evaluate(async () => (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks().length)).toBe(1);
    const shot = await tester.capture("home");
    expect(readFileSync(shot.ariaPath, "utf8")).toContain("Home");
    expect(existsSync(shot.axePath)).toBe(true);
    await tester.captureZoom200("home");
    await tester.captureRootFont200("home");
    expect(await tester.page.evaluate(() => document.documentElement.style.fontSize)).toBe("");
    const summary = await tester.close();
    expect(summary.stubs).toEqual(["getUserMedia"]);
    // Linux WebKit reports no quota, so only the shape is fixed; the Blob write is the preflight check.
    expect(Object.keys(summary.storage).sort()).toEqual(["quota", "usage"]);
    expect(Object.values(summary.storage).every((value) => value === null || Number.isFinite(value))).toBe(true);

    const again = await openUsabilityTester(input, { launch });
    expect(await again.page.evaluate(() => localStorage.getItem("tester"))).toBe("kept");
    await again.close();
  } finally {
    await stopFixtureServer(server);
  }
});
