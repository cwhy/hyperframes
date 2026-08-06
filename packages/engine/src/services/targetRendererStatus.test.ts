import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CDPSession, Page } from "puppeteer-core";
import { describe, expect, it } from "vitest";

import {
  TARGET_RENDERER_ACK_SCHEMA,
  TargetRendererStatusTracker,
  resolveTargetRendererTraceMapping,
} from "./targetRendererStatus.js";

describe("target renderer trace mapping", () => {
  it("maps the exact main-frame id and URL to the latest Chromium renderer PID", () => {
    expect(
      resolveTargetRendererTraceMapping(
        [
          {
            name: "TracingStartedInBrowser",
            args: {
              data: {
                frames: [
                  { frame: "other", url: "http://127.0.0.1/other", processId: 301 },
                  { frame: "main", url: "http://127.0.0.1/index.html", processId: 302 },
                ],
              },
            },
          },
          {
            name: "ProcessReadyInBrowser",
            args: { data: { frame: "main", processId: 303 } },
          },
        ],
        "main",
        "http://127.0.0.1/index.html",
      ),
    ).toEqual({
      rendererPid: 303,
      exactUrlObserved: true,
      evidenceEvent: "ProcessReadyInBrowser",
    });
  });

  it("rejects generic renderer metadata without exact URL/frame causality", () => {
    expect(() =>
      resolveTargetRendererTraceMapping(
        [
          {
            name: "TracingStartedInBrowser",
            args: {
              data: {
                frames: [{ frame: "other", url: "http://127.0.0.1/index.html", processId: 302 }],
              },
            },
          },
        ],
        "main",
        "http://127.0.0.1/index.html",
      ),
    ).toThrow("exact target URL/frame");
  });

  it("blocks a checkpoint until the exact sequence, target, and renderer PID are ACKed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "target-renderer-status-test-"));
    const statusPath = join(directory, "status.json");
    const ackPath = join(directory, "ack.json");
    class FakeSession extends EventEmitter {
      readonly sentMethods: string[] = [];

      constructor(readonly scope: "page" | "browser") {
        super();
      }

      async send(method: string): Promise<unknown> {
        this.sentMethods.push(method);
        if (method.startsWith("Tracing.") && this.scope !== "page") {
          throw new Error("Tracing must run on the page-target CDP session");
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: { frame: { id: "frame-a", url: "http://127.0.0.1:4321/index.html" } },
          };
        }
        if (method === "Target.getTargetInfo") {
          return {
            targetInfo: {
              targetId: "target-a",
              type: "page",
              url: "http://127.0.0.1:4321/index.html",
            },
          };
        }
        if (method === "SystemInfo.getProcessInfo") {
          if (this.scope !== "browser") {
            throw new Error("SystemInfo.getProcessInfo requires the browser-target session");
          }
          return { processInfo: [{ id: 302, type: "renderer", cpuTime: 0 }] };
        }
        if (method === "Tracing.end") {
          queueMicrotask(() => {
            this.emit("Tracing.dataCollected", {
              value: [
                {
                  name: "TracingStartedInBrowser",
                  args: {
                    data: {
                      frames: [
                        {
                          frame: "frame-a",
                          url: "http://127.0.0.1:4321/index.html",
                          processId: 302,
                        },
                      ],
                    },
                  },
                },
              ],
            });
            this.emit("Tracing.tracingComplete", { dataLossOccurred: false });
          });
        }
        return {};
      }

      async detach(): Promise<void> {}
    }

    const browserSession = new FakeSession("browser");
    const pageSession = new FakeSession("page");
    const page = {
      createCDPSession: async () => pageSession as unknown as CDPSession,
      url: () => "http://127.0.0.1:4321/index.html",
      browser: () => ({
        target: () => ({
          createCDPSession: async () => browserSession as unknown as CDPSession,
        }),
      }),
    } as unknown as Page;

    try {
      const tracker = new TargetRendererStatusTracker(page, statusPath, ackPath, 200);
      let ackSequence = 0;
      const writeAckAtomically = async (value: unknown) => {
        const temporaryPath = `${ackPath}.${++ackSequence}.tmp`;
        await writeFile(temporaryPath, `${JSON.stringify(value)}\n`);
        await rename(temporaryPath, ackPath);
      };
      let settled = false;
      const pending = tracker.checkpoint("navigated").finally(() => {
        settled = true;
      });

      let status: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          status = JSON.parse(await readFile(statusPath, "utf8"));
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      }
      expect(status).toMatchObject({ sequence: 1, targetId: "target-a", rendererPid: 302 });
      expect(settled).toBe(false);

      await writeAckAtomically({
        schemaVersion: TARGET_RENDERER_ACK_SCHEMA,
        sequence: 1,
        targetId: "target-a",
        rendererPid: 999,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);

      await writeAckAtomically({
        schemaVersion: TARGET_RENDERER_ACK_SCHEMA,
        sequence: 1,
        targetId: "target-a",
        rendererPid: 302,
      });
      await pending;
      expect(settled).toBe(true);
      expect(pageSession.sentMethods).toContain("Tracing.start");
      expect(pageSession.sentMethods).toContain("Tracing.end");
      expect(browserSession.sentMethods).not.toContain("Tracing.start");
      expect(browserSession.sentMethods).toContain("SystemInfo.getProcessInfo");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("settles trace cleanup before detaching when a parallel metadata request fails", async () => {
    const order: string[] = [];
    class PageSession extends EventEmitter {
      async send(method: string): Promise<unknown> {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: { frame: { id: "frame-a", url: "http://127.0.0.1:4321/index.html" } },
          };
        }
        if (method === "Target.getTargetInfo") {
          return {
            targetInfo: {
              targetId: "target-a",
              type: "page",
              url: "http://127.0.0.1:4321/index.html",
            },
          };
        }
        if (method === "Tracing.end") {
          setTimeout(() => {
            order.push("trace-complete");
            this.emit("Tracing.tracingComplete", { dataLossOccurred: false });
          }, 20);
        }
        return {};
      }

      async detach(): Promise<void> {
        order.push("page-detach");
      }
    }
    class BrowserSession extends EventEmitter {
      async send(method: string): Promise<unknown> {
        if (method === "SystemInfo.getProcessInfo") {
          throw new Error("process metadata failed");
        }
        return {};
      }

      async detach(): Promise<void> {
        order.push("browser-detach");
      }
    }

    const pageSession = new PageSession();
    const browserSession = new BrowserSession();
    const page = {
      createCDPSession: async () => pageSession as unknown as CDPSession,
      url: () => "http://127.0.0.1:4321/index.html",
      browser: () => ({
        target: () => ({
          createCDPSession: async () => browserSession as unknown as CDPSession,
        }),
      }),
    } as unknown as Page;
    const tracker = new TargetRendererStatusTracker(page, "/tmp/status.json", "/tmp/ack.json", 200);

    await expect(tracker.checkpoint("navigated")).rejects.toThrow("process metadata failed");

    expect(order[0]).toBe("trace-complete");
    expect(order.slice(1).sort()).toEqual(["browser-detach", "page-detach"]);
    expect(pageSession.listenerCount("Tracing.dataCollected")).toBe(0);
    expect(pageSession.listenerCount("Tracing.tracingComplete")).toBe(0);
  });
});
