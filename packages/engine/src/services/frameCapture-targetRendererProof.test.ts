import type { CDPSession, Page } from "puppeteer-core";
import { describe, expect, it, vi } from "vitest";

import type { CaptureSession } from "./frameCapture.js";
import {
  captureFramesBatchPipelined,
  captureFrameToBuffer,
  captureFrameToBufferPipelined,
  closeCaptureSession,
  recaptureDrawElementFrameForVerify,
} from "./frameCapture.js";

function proofSession(overrides: Partial<CaptureSession> = {}): CaptureSession {
  return {
    targetRendererStatusTracker: {},
    ...overrides,
  } as unknown as CaptureSession;
}

type ProofTracker = NonNullable<CaptureSession["targetRendererStatusTracker"]>;

function cleanupProofSession({
  canEmitCompletedCheckpoint,
  checkpoint,
  close,
  release,
}: {
  canEmitCompletedCheckpoint: boolean;
  checkpoint: ProofTracker["checkpoint"];
  close: () => Promise<void>;
  release: () => Promise<void>;
}): CaptureSession {
  return proofSession({
    browser: {},
    browserLease: { release, forceRelease: vi.fn() },
    page: { close },
    isInitialized: true,
    targetRendererStatusTracker: {
      canEmitCompletedCheckpoint,
      checkpoint,
    } as ProofTracker,
  });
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

  it("does not overwrite a failed checkpoint with completed during generic cleanup", async () => {
    const checkpoint = vi.fn();
    const close = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    const session = cleanupProofSession({
      canEmitCompletedCheckpoint: false,
      checkpoint,
      close,
      release,
    });

    await closeCaptureSession(session);

    expect(checkpoint).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("emits completed during cleanup after an acknowledged checkpoint", async () => {
    const checkpoint = vi.fn(async () => {});
    const session = cleanupProofSession({
      canEmitCompletedCheckpoint: true,
      checkpoint,
      close: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    });

    await closeCaptureSession(session);

    expect(checkpoint).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledWith("completed");
  });

  it("shares one completion and resource release across concurrent cleanup calls", async () => {
    let resolveCompletion = () => {};
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const checkpoint = vi.fn(() => completion);
    const close = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    const session = cleanupProofSession({
      canEmitCompletedCheckpoint: true,
      checkpoint,
      close,
      release,
    });

    const firstClose = closeCaptureSession(session);
    const concurrentClose = closeCaptureSession(session);

    expect(concurrentClose).toBe(firstClose);
    await Promise.resolve();
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledWith("completed");
    expect(close).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();

    resolveCompletion();
    await Promise.all([firstClose, concurrentClose]);

    expect(close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(session.pageReleased).toBe(true);
    expect(session.browserReleased).toBe(true);
    expect(session.closePromise).toBeUndefined();
  });
});
