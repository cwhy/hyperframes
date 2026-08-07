import { buildChromeArgs as buildEngineChromeArgs } from "@hyperframes/engine";

export type BrowserProfileCaptureMode = "beginframe" | "drawelement" | "screenshot";
export type BrowserProfileGpuMode = "auto" | "hardware" | "software";

export interface BuildChromeArgsOptions {
  width: number;
  height: number;
  captureMode?: BrowserProfileCaptureMode;
  platform?: NodeJS.Platform;
}

export interface BuildChromeArgsConfig {
  browserGpuMode?: BrowserProfileGpuMode;
  disableGpu?: boolean;
}

/**
 * Return the exact Chrome launch profile used by HyperFrames capture.
 *
 * This narrow public wrapper delegates to the engine's single source of truth
 * while keeping `@hyperframes/engine` bundled inside the CLI package at runtime.
 */
export function buildChromeArgs(
  options: BuildChromeArgsOptions,
  config?: BuildChromeArgsConfig,
): string[] {
  return buildEngineChromeArgs(options, config);
}
