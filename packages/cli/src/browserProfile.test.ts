import { afterEach, describe, expect, it } from "vitest";
import { buildChromeArgs as buildEngineChromeArgs } from "@hyperframes/engine";
import { buildChromeArgs } from "./browserProfile.js";

describe("public browser profile", () => {
  const originalSandboxMode = process.env.PRODUCER_BROWSER_SANDBOX_MODE;

  afterEach(() => {
    if (originalSandboxMode === undefined) {
      delete process.env.PRODUCER_BROWSER_SANDBOX_MODE;
    } else {
      process.env.PRODUCER_BROWSER_SANDBOX_MODE = originalSandboxMode;
    }
  });

  it("ships the engine's exact container-compatible software screenshot profile", () => {
    process.env.PRODUCER_BROWSER_SANDBOX_MODE = "container-compatible";
    const options = {
      width: 1920,
      height: 1080,
      captureMode: "screenshot" as const,
      platform: "linux" as const,
    };
    const config = { browserGpuMode: "software" as const };

    const publicArgs = buildChromeArgs(options, config);

    expect(publicArgs).toEqual(buildEngineChromeArgs(options, config));
    expect(publicArgs).toContain("--disable-gpu-compositing");
    expect(publicArgs).toContain("--disable-partial-raster");
    expect(publicArgs).not.toContain("--run-all-compositor-stages-before-draw");
    expect(publicArgs).toContain("--site-per-process");
    expect(publicArgs).toContain("--no-sandbox");
    expect(publicArgs).toContain("--disable-setuid-sandbox");
    expect(publicArgs).toContain("--no-zygote");
    expect(publicArgs).not.toContain("--disable-site-isolation-trials");
    expect(publicArgs.find((arg) => arg.startsWith("--disable-features="))).not.toContain(
      "site-per-process",
    );
  });
});
