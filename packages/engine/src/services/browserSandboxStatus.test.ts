import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Browser } from "puppeteer-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _fitSandboxStatusDocumentForTests,
  _truncateSandboxStatusUtf8ForTests,
  captureBrowserSandboxStatus,
  type BrowserSandboxStatusV1,
} from "./browserSandboxStatus.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "hf-sandbox-status-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("browser sandbox status capture", () => {
  it("is completely inert when the opt-in path is absent", async () => {
    const browser = { newPage: vi.fn() } as unknown as Browser;

    await captureBrowserSandboxStatus(browser, undefined);

    expect(browser.newPage).not.toHaveBeenCalled();
  });

  it("captures chrome://sandbox from the passed Browser and closes its temporary page", async () => {
    const outputPath = join(makeTemporaryDirectory(), "sandbox-status.json");
    const close = vi.fn().mockResolvedValue(undefined);
    const goto = vi.fn().mockResolvedValue(null);
    const evaluate = vi.fn().mockResolvedValue({
      bodyText: "Sandbox Status\nSeccomp-BPF sandbox: Yes",
      rows: [{ label: "Seccomp-BPF sandbox", value: "Yes" }],
    });
    const browser = {
      process: vi.fn().mockReturnValue({ pid: 4242 }),
      newPage: vi.fn().mockResolvedValue({ goto, evaluate, close }),
    } as unknown as Browser;

    await captureBrowserSandboxStatus(browser, outputPath);

    const status = JSON.parse(readFileSync(outputPath, "utf8")) as BrowserSandboxStatusV1;
    expect(browser.newPage).toHaveBeenCalledOnce();
    expect(goto).toHaveBeenCalledWith("chrome://sandbox", { waitUntil: "domcontentloaded" });
    expect(status).toMatchObject({
      schemaVersion: "hyperframes.chromium-sandbox.v1",
      browserPid: 4242,
      url: "chrome://sandbox",
      bodyTextTruncated: false,
      rowsTruncated: false,
      rows: [{ label: "Seccomp-BPF sandbox", value: "Yes" }],
    });
    expect(statSync(outputPath).mode & 0o777).toBe(0o600);
    expect(close).toHaveBeenCalledOnce();
  });

  it("propagates capture failures and still closes the temporary page", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const browser = {
      process: vi.fn().mockReturnValue({ pid: 4242 }),
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockRejectedValue(new Error("sandbox page unavailable")),
        close,
      }),
    } as unknown as Browser;

    await expect(
      captureBrowserSandboxStatus(browser, join(makeTemporaryDirectory(), "status.json")),
    ).rejects.toThrow("sandbox page unavailable");
    expect(close).toHaveBeenCalledOnce();
  });

  it("caps UTF-8 text without splitting a code point", () => {
    const result = _truncateSandboxStatusUtf8ForTests("a🙂b", 5);

    expect(result).toEqual({ value: "a🙂", truncated: true });
    expect(Buffer.byteLength(result.value, "utf8")).toBe(5);
  });

  it("bounds the complete serialized status document to the consumer's 64 KiB limit", () => {
    const status = _fitSandboxStatusDocumentForTests({
      schemaVersion: "hyperframes.chromium-sandbox.v1",
      browserPid: 4242,
      capturedAt: "2026-08-06T00:00:00.000Z",
      url: "chrome://sandbox",
      bodyText: "\\".repeat(32 * 1024),
      bodyTextTruncated: false,
      rows: [
        { label: "Layer 1 Sandbox", value: "SUID" },
        { label: "PID namespaces", value: "Yes" },
        { label: "Network namespaces", value: "Yes" },
        { label: "Seccomp-BPF sandbox", value: "Yes" },
      ],
      rowsTruncated: false,
    });

    expect(Buffer.byteLength(`${JSON.stringify(status)}\n`, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(status.bodyTextTruncated).toBe(true);
    expect(status.rows).toHaveLength(4);
    expect(status.rowsTruncated).toBe(false);
  });
});
