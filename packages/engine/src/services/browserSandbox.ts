export const BROWSER_SANDBOX_MODE_ENV = "PRODUCER_BROWSER_SANDBOX_MODE";

export type BrowserSandboxMode = "container-compatible" | "legacy-unsafe" | "strict";

export function resolveBrowserSandboxMode(
  rawValue: string | undefined = process.env[BROWSER_SANDBOX_MODE_ENV],
): BrowserSandboxMode {
  const value = rawValue?.trim().toLowerCase();
  if (value === undefined || value === "" || value === "legacy-unsafe") {
    return "legacy-unsafe";
  }
  if (value === "container-compatible" || value === "strict") return value;
  throw new Error(
    `${BROWSER_SANDBOX_MODE_ENV} must be "container-compatible", "legacy-unsafe", or "strict"; received ${JSON.stringify(rawValue)}`,
  );
}

export function assertBrowserSandboxRuntime(
  mode: BrowserSandboxMode,
  runtime: { platform: NodeJS.Platform; uid: number | undefined } = {
    platform: process.platform,
    uid: process.getuid?.(),
  },
): void {
  if (mode !== "legacy-unsafe" && runtime.platform === "linux" && runtime.uid === undefined) {
    throw new Error(
      `${BROWSER_SANDBOX_MODE_ENV}=${mode} requires HyperFrames to verify a non-root Linux user`,
    );
  }
  if (mode !== "legacy-unsafe" && runtime.platform === "linux" && runtime.uid === 0) {
    throw new Error(
      `${BROWSER_SANDBOX_MODE_ENV}=${mode} requires HyperFrames to run as a non-root user`,
    );
  }
}

export function getBrowserSandboxLaunchArgs(mode: BrowserSandboxMode): string[] {
  if (mode === "strict") return ["--site-per-process"];
  if (mode === "container-compatible") {
    return ["--site-per-process", "--no-sandbox", "--disable-setuid-sandbox"];
  }
  return ["--no-sandbox", "--disable-setuid-sandbox"];
}

export function getBrowserSandboxProcessArgs(mode: BrowserSandboxMode): string[] {
  return mode === "strict" ? [] : ["--no-zygote"];
}

export function buildDisabledBrowserFeaturesArg(
  features: readonly string[],
  mode: BrowserSandboxMode,
): string {
  const disabledFeatures =
    mode !== "legacy-unsafe"
      ? features.filter((feature) => feature !== "IsolateOrigins" && feature !== "site-per-process")
      : [...features];
  return `--disable-features=${disabledFeatures.join(",")}`;
}
