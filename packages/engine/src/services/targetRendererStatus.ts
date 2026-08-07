import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { CDPSession, Page } from "puppeteer-core";

export const TARGET_RENDERER_STATUS_PATH_ENV = "PRODUCER_TARGET_RENDERER_STATUS_PATH";
export const TARGET_RENDERER_ACK_PATH_ENV = "PRODUCER_TARGET_RENDERER_ACK_PATH";
export const TARGET_RENDERER_STATUS_SCHEMA = "hyperframes.target-renderer.v1";
export const TARGET_RENDERER_ACK_SCHEMA = "hyperframes.target-renderer-ack.v1";

const ACK_TIMEOUT_MS = 5_000;
const MAX_ACK_BYTES = 4 * 1024;
const TRACE_TIMEOUT_MS = 5_000;

export type TargetRendererCheckpointPhase = "navigated" | "frame" | "completed";

interface TraceEvent {
  name?: string;
  args?: {
    data?: {
      frame?: string;
      processId?: number;
      url?: string;
      frames?: Array<{
        frame?: string;
        processId?: number;
        url?: string;
      }>;
    };
  };
}

export interface TargetRendererTraceMapping {
  rendererPid: number;
  exactUrlObserved: boolean;
  evidenceEvent: "TracingStartedInBrowser" | "FrameCommittedInBrowser" | "ProcessReadyInBrowser";
}

export interface TargetRendererStatusV1 {
  schemaVersion: typeof TARGET_RENDERER_STATUS_SCHEMA;
  sequence: number;
  phase: TargetRendererCheckpointPhase;
  frameIndex?: number;
  capturedAt: string;
  browserPid: number;
  targetId: string;
  targetType: string;
  frameId: string;
  targetUrl: string;
  rendererPid: number;
  rendererPids: number[];
  processInfoType: string;
  traceEvidenceEvent: TargetRendererTraceMapping["evidenceEvent"];
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

/** Resolve only the process mapped by Chromium trace metadata to the exact main frame. */
export function resolveTargetRendererTraceMapping(
  events: readonly TraceEvent[],
  frameId: string,
  targetUrl: string,
): TargetRendererTraceMapping {
  const candidates: Array<{
    rendererPid: number;
    url?: string;
    evidenceEvent: TargetRendererTraceMapping["evidenceEvent"];
  }> = [];

  for (const event of events) {
    if (event.name === "TracingStartedInBrowser") {
      for (const frame of event.args?.data?.frames ?? []) {
        if (frame.frame === frameId && isPositiveSafeInteger(frame.processId)) {
          candidates.push({
            rendererPid: frame.processId,
            url: frame.url,
            evidenceEvent: "TracingStartedInBrowser",
          });
        }
      }
      continue;
    }
    if (event.name !== "FrameCommittedInBrowser" && event.name !== "ProcessReadyInBrowser") {
      continue;
    }
    const data = event.args?.data;
    if (data?.frame === frameId && isPositiveSafeInteger(data.processId)) {
      candidates.push({
        rendererPid: data.processId,
        url: data.url,
        evidenceEvent: event.name,
      });
    }
  }

  const exactUrlObserved = candidates.some(({ url }) => url === targetUrl);
  const latest = candidates.at(-1);
  if (!latest || !exactUrlObserved) {
    throw new Error("Trace metadata did not map the exact target URL/frame to a renderer PID");
  }
  return {
    rendererPid: latest.rendererPid,
    exactUrlObserved,
    evidenceEvent: latest.evidenceEvent,
  };
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  if (!isAbsolute(path)) throw new Error("Target renderer status path must be absolute");
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, path);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function waitForAcknowledgement(
  path: string,
  status: Pick<TargetRendererStatusV1, "sequence" | "targetId" | "rendererPid">,
): Promise<void> {
  const deadline = Date.now() + ACK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const bytes = await readFile(path);
      if (bytes.byteLength > MAX_ACK_BYTES) throw new Error("Target renderer ACK is oversized");
      const acknowledgement = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
      if (
        acknowledgement.schemaVersion === TARGET_RENDERER_ACK_SCHEMA &&
        acknowledgement.sequence === status.sequence &&
        acknowledgement.targetId === status.targetId &&
        acknowledgement.rendererPid === status.rendererPid
      ) {
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Target renderer checkpoint ${status.sequence} was not acknowledged`);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timeout.unref();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function collectTraceSnapshot(pageSession: CDPSession): Promise<TraceEvent[]> {
  const events: TraceEvent[] = [];
  const onData = (event: { value?: TraceEvent[] }) => {
    if (Array.isArray(event.value)) events.push(...event.value);
  };
  let resolveComplete = () => {};
  const complete = new Promise<void>((resolve) => {
    resolveComplete = resolve;
  });
  const onComplete = () => resolveComplete();
  let tracingMayBeActive = false;
  let endCommandCompleted = false;
  pageSession.on("Tracing.dataCollected", onData);
  pageSession.on("Tracing.tracingComplete", onComplete);
  try {
    tracingMayBeActive = true;
    await withTimeout(
      pageSession.send("Tracing.start", {
        transferMode: "ReportEvents",
        traceConfig: {
          recordMode: "recordUntilFull",
          includedCategories: [
            "__metadata",
            "devtools.timeline",
            "disabled-by-default-devtools.timeline",
          ],
        },
      }),
      TRACE_TIMEOUT_MS,
      "Tracing.start",
    );
    await withTimeout(
      pageSession.send("Runtime.evaluate", { expression: "void 0", returnByValue: true }),
      TRACE_TIMEOUT_MS,
      "Trace Runtime.evaluate",
    );
    await withTimeout(
      pageSession.send("Tracing.recordClockSyncMarker", {
        syncId: `target-renderer-${randomUUID()}`,
      }),
      TRACE_TIMEOUT_MS,
      "Tracing.recordClockSyncMarker",
    );
    await withTimeout(pageSession.send("Tracing.end"), TRACE_TIMEOUT_MS, "Tracing.end");
    endCommandCompleted = true;
    await withTimeout(complete, TRACE_TIMEOUT_MS, "Tracing.tracingComplete");
    tracingMayBeActive = false;
    return events;
  } catch (error) {
    if (tracingMayBeActive && !endCommandCompleted) {
      await withTimeout(
        pageSession.send("Tracing.end"),
        TRACE_TIMEOUT_MS,
        "Tracing.end cleanup",
      ).catch(() => {});
    }
    if (tracingMayBeActive) {
      await withTimeout(complete, TRACE_TIMEOUT_MS, "Tracing.tracingComplete cleanup").catch(
        () => {},
      );
    }
    throw error;
  } finally {
    pageSession.off("Tracing.dataCollected", onData);
    pageSession.off("Tracing.tracingComplete", onComplete);
  }
}

export class TargetRendererStatusTracker {
  readonly #page: Page;
  readonly #statusPath: string;
  readonly #ackPath: string;
  readonly #browserPid: number;
  readonly #rendererPids = new Set<number>();
  #sequence = 0;
  #state: "empty" | "checkpointing" | "active" | "failed" | "completed" = "empty";

  constructor(page: Page, statusPath: string, ackPath: string, browserPid: number) {
    this.#page = page;
    this.#statusPath = statusPath;
    this.#ackPath = ackPath;
    this.#browserPid = browserPid;
  }

  /**
   * A terminal `completed` checkpoint is valid only after at least one prior
   * checkpoint was acknowledged and no later checkpoint failed. In particular,
   * cleanup must not replace an unacknowledged status with a misleading
   * `completed` status.
   */
  get canEmitCompletedCheckpoint(): boolean {
    return this.#state === "active";
  }

  #beginCheckpoint(phase: TargetRendererCheckpointPhase): void {
    if (this.#state === "failed") {
      throw new Error("Target renderer checkpoint protocol has already failed");
    }
    if (this.#state === "completed") {
      throw new Error("Target renderer checkpoint protocol has already completed");
    }
    if (this.#state === "checkpointing") {
      // Never queue or overlap status-file writes. A second caller means the
      // observed sequence can no longer prove one ordered render, so poison the
      // protocol and leave the first caller's status as the final evidence.
      this.#state = "failed";
      throw new Error("Target renderer checkpoint protocol does not allow concurrent calls");
    }
    if (phase === "completed" && this.#state !== "active") {
      throw new Error("Target renderer completion requires an acknowledged checkpoint");
    }

    this.#state = "checkpointing";
  }

  #finishCheckpoint(phase: TargetRendererCheckpointPhase): void {
    if (this.#state !== "checkpointing") {
      // A concurrent caller may have invalidated the protocol while this call
      // was awaiting its ACK or detaching CDP sessions. It must not be allowed
      // to restore the tracker to an apparently healthy state.
      this.#state = "failed";
      throw new Error("Target renderer checkpoint protocol was invalidated while in flight");
    }
    this.#state = phase === "completed" ? "completed" : "active";
  }

  async #collectStatus(
    pageSession: CDPSession,
    browserSession: CDPSession,
    phase: TargetRendererCheckpointPhase,
    frameIndex?: number,
  ): Promise<TargetRendererStatusV1> {
    const tracePromise = collectTraceSnapshot(pageSession);
    try {
      const [events, frameTreeResult, targetInfoResult, processInfoResult] = await Promise.all([
        tracePromise,
        pageSession.send("Page.getFrameTree"),
        pageSession.send("Target.getTargetInfo"),
        browserSession.send("SystemInfo.getProcessInfo"),
      ]);
      const frame = frameTreeResult.frameTree.frame;
      const target = targetInfoResult.targetInfo;
      const targetUrl = this.#page.url();
      if (frame.url !== targetUrl || target.url !== targetUrl || target.type !== "page") {
        throw new Error("Page, frame-tree, and target metadata do not identify one exact page");
      }

      const mapping = resolveTargetRendererTraceMapping(events, frame.id, targetUrl);
      const processInfo = processInfoResult.processInfo.find(
        ({ id }) => id === mapping.rendererPid,
      );
      if (processInfo?.type !== "renderer") {
        throw new Error("Mapped target PID is not a live Chromium renderer process");
      }

      this.#rendererPids.add(mapping.rendererPid);
      return {
        schemaVersion: TARGET_RENDERER_STATUS_SCHEMA,
        sequence: ++this.#sequence,
        phase,
        ...(frameIndex === undefined ? {} : { frameIndex }),
        capturedAt: new Date().toISOString(),
        browserPid: this.#browserPid,
        targetId: target.targetId,
        targetType: target.type,
        frameId: frame.id,
        targetUrl,
        rendererPid: mapping.rendererPid,
        rendererPids: [...this.#rendererPids],
        processInfoType: processInfo.type,
        traceEvidenceEvent: mapping.evidenceEvent,
      };
    } finally {
      // Promise.all rejects as soon as any metadata request fails. Do not detach
      // the CDP sessions until tracing has reached its own bounded cleanup path.
      await tracePromise.catch(() => {});
    }
  }

  async checkpoint(phase: TargetRendererCheckpointPhase, frameIndex?: number): Promise<void> {
    this.#beginCheckpoint(phase);
    let pageSession: CDPSession | undefined;
    let browserSession: CDPSession | undefined;
    try {
      pageSession = await this.#page.createCDPSession();
      browserSession = await this.#page.browser().target().createCDPSession();
      const status = await this.#collectStatus(pageSession, browserSession, phase, frameIndex);
      await writeJsonAtomically(this.#statusPath, status);
      await waitForAcknowledgement(this.#ackPath, status);
    } catch (error) {
      this.#state = "failed";
      throw error;
    } finally {
      await Promise.all([
        pageSession
          ? withTimeout(pageSession.detach(), TRACE_TIMEOUT_MS, "Page CDP detach").catch(() => {})
          : undefined,
        browserSession
          ? withTimeout(browserSession.detach(), TRACE_TIMEOUT_MS, "Browser CDP detach").catch(
              () => {},
            )
          : undefined,
      ]);
    }
    this.#finishCheckpoint(phase);
  }
}

/** Inert unless both canary-only status and acknowledgement paths are set. */
export function createTargetRendererStatusTracker(
  page: Page,
  environment = process.env,
): TargetRendererStatusTracker | undefined {
  const statusPath = environment[TARGET_RENDERER_STATUS_PATH_ENV]?.trim();
  const ackPath = environment[TARGET_RENDERER_ACK_PATH_ENV]?.trim();
  if (!statusPath && !ackPath) return undefined;
  if (!statusPath || !ackPath || !isAbsolute(statusPath) || !isAbsolute(ackPath)) {
    throw new Error("Both target renderer status/ACK paths must be absolute");
  }
  const browserPid = page.browser().process()?.pid;
  if (!isPositiveSafeInteger(browserPid)) {
    throw new Error("Unable to identify browser PID for target renderer status");
  }
  return new TargetRendererStatusTracker(page, statusPath, ackPath, browserPid);
}
