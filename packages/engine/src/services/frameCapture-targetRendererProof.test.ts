import type { CDPSession, Page } from "puppeteer-core";
import { describe, expect, it, vi } from "vitest";

import type { CaptureSession } from "./frameCapture.js";
import {
  captureFramesBatchPipelined,
  captureFrameToBuffer,
  captureFrameToBufferPipelined,
  recaptureDrawElementFrameForVerify,
} from "./frameCapture.js";

function proofSession(overrides: Partial<CaptureSession> = {}): CaptureSession {
  return {
    targetRendererStatusTracker: {},
    ...overrides,
  } as unknown as CaptureSession;
}

describe("target renderer frame proof", () => {
  it("acknowledges the target renderer only after synchronous screenshot capture", async () => {
    const order: string[] = [];
    const cdpSession = {
      send: vi.fn(async (method: string) => {
        if (method !== "Page.captureScreenshot") throw new Error(`Unexpected CDP call: ${method}`);
        order.push("capture");
        return { data: Buffer.from("captured-frame").toString("base64") };
      }),
    } as unknown as CDPSession;
    const page = {
      evaluate: vi.fn(async () => false),
      createCDPSession: vi.fn(async () => cdpSession),
    } as unknown as Page;
    const checkpoint = vi.fn(async () => {
      order.push("checkpoint");
    });
    const session = proofSession({
      page,
      options: {
        width: 1920,
        height: 1080,
        fps: { num: 30, den: 1 },
        format: "jpeg",
      },
      onBeforeCapture: null,
      isInitialized: true,
      captureMode: "screenshot",
      capturePerf: {
        frames: 0,
        seekMs: 0,
        beforeCaptureMs: 0,
        screenshotMs: 0,
        totalMs: 0,
        frameMs: [],
      },
      targetRendererStatusTracker: { checkpoint } as unknown as NonNullable<
        CaptureSession["targetRendererStatusTracker"]
      >,
    });

    const result = await captureFrameToBuffer(session, 4, 4 / 30);

    expect(result.buffer.toString()).toBe("captured-frame");
    expect(order).toEqual(["capture", "checkpoint"]);
    expect(checkpoint).toHaveBeenCalledWith("frame", 4);
  });

  it("fails closed instead of reusing a static-deduplicated frame", async () => {
    const session = proofSession({
      options: { fps: { num: 30, den: 1 } } as CaptureSession["options"],
      staticFrames: new Set([0]),
      lastFrameBuffer: Buffer.from("prior-frame"),
    });

    await expect(captureFrameToBuffer(session, 0, 0)).rejects.toThrow(
      "does not support static-frame deduplication",
    );
  });

  it("fails closed on asynchronous worker and batch capture paths", async () => {
    const session = proofSession();

    await expect(captureFrameToBufferPipelined(session, 0, 0)).rejects.toThrow(
      "does not support pipelined worker capture",
    );
    await expect(recaptureDrawElementFrameForVerify(session, 0, 0)).rejects.toThrow(
      "does not support pipelined verification recapture",
    );
    await expect(captureFramesBatchPipelined(session, [0], [0])).rejects.toThrow(
      "does not support batch capture",
    );
  });
});
