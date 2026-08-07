import { describe, expect, it } from "vitest";

import {
  assertBrowserSandboxRuntime,
  buildDisabledBrowserFeaturesArg,
  getBrowserSandboxLaunchArgs,
  getBrowserSandboxProcessArgs,
  resolveBrowserSandboxMode,
} from "./browserSandbox.js";

describe("browser sandbox policy", () => {
  it("keeps the existing unsafe launch policy unless strict mode is explicit", () => {
    expect(resolveBrowserSandboxMode(undefined)).toBe("legacy-unsafe");
    expect(getBrowserSandboxLaunchArgs("legacy-unsafe")).toEqual([
      "--no-sandbox",
      "--disable-setuid-sandbox",
    ]);
    expect(getBrowserSandboxProcessArgs("legacy-unsafe")).toEqual(["--no-zygote"]);
  });

  it("enables site isolation without sandbox-disabling launch switches in strict mode", () => {
    expect(resolveBrowserSandboxMode(" strict ")).toBe("strict");
    expect(getBrowserSandboxLaunchArgs("strict")).toEqual(["--site-per-process"]);
    expect(getBrowserSandboxProcessArgs("strict")).toEqual([]);
    expect(
      buildDisabledBrowserFeaturesArg(
        ["AudioServiceOutOfProcess", "IsolateOrigins", "site-per-process", "Translate"],
        "strict",
      ),
    ).toBe("--disable-features=AudioServiceOutOfProcess,Translate");
  });

  it("keeps site isolation while disabling only the incompatible OS sandbox in container mode", () => {
    expect(resolveBrowserSandboxMode(" container-compatible ")).toBe("container-compatible");
    expect(getBrowserSandboxLaunchArgs("container-compatible")).toEqual([
      "--site-per-process",
      "--no-sandbox",
      "--disable-setuid-sandbox",
    ]);
    expect(getBrowserSandboxProcessArgs("container-compatible")).toEqual(["--no-zygote"]);
    expect(
      buildDisabledBrowserFeaturesArg(
        ["AudioServiceOutOfProcess", "IsolateOrigins", "site-per-process", "Translate"],
        "container-compatible",
      ),
    ).toBe("--disable-features=AudioServiceOutOfProcess,Translate");
  });

  it("rejects unknown modes instead of silently weakening the browser policy", () => {
    expect(() => resolveBrowserSandboxMode("enabled")).toThrow(
      'PRODUCER_BROWSER_SANDBOX_MODE must be "container-compatible", "legacy-unsafe", or "strict"',
    );
  });

  it("rejects a strict Linux launch as root", () => {
    expect(() => assertBrowserSandboxRuntime("strict", { platform: "linux", uid: 0 })).toThrow(
      "requires HyperFrames to run as a non-root user",
    );
    expect(() =>
      assertBrowserSandboxRuntime("strict", { platform: "linux", uid: 1000 }),
    ).not.toThrow();
  });

  it("rejects strict Linux mode when the process uid cannot be verified", () => {
    expect(() =>
      assertBrowserSandboxRuntime("strict", { platform: "linux", uid: undefined }),
    ).toThrow("requires HyperFrames to verify a non-root Linux user");
  });

  it("requires a non-root Linux user in container-compatible mode", () => {
    expect(() =>
      assertBrowserSandboxRuntime("container-compatible", { platform: "linux", uid: 0 }),
    ).toThrow("requires HyperFrames to run as a non-root user");
    expect(() =>
      assertBrowserSandboxRuntime("container-compatible", { platform: "linux", uid: 1000 }),
    ).not.toThrow();
  });
});
