import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { Browser } from "puppeteer-core";

const STATUS_URL = "chrome://sandbox";
export const BROWSER_SANDBOX_STATUS_PATH_ENV = "PRODUCER_SANDBOX_STATUS_PATH";
const MAX_STATUS_DOCUMENT_BYTES = 64 * 1024;
const MAX_BODY_TEXT_BYTES = 32 * 1024;
const MAX_ROWS = 64;
const MAX_ROW_FIELD_BYTES = 256;

interface BrowserSandboxStatusRow {
  label: string;
  value: string;
}

export interface BrowserSandboxStatusV1 {
  schemaVersion: "hyperframes.chromium-sandbox.v1";
  browserPid: number;
  capturedAt: string;
  url: typeof STATUS_URL;
  bodyText: string;
  bodyTextTruncated: boolean;
  rows: BrowserSandboxStatusRow[];
  rowsTruncated: boolean;
}

interface CapturedSandboxPage {
  bodyText: string;
  rows: BrowserSandboxStatusRow[];
}

function truncateUtf8(value: string, maximumBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) {
    return { value, truncated: false };
  }

  let byteLength = 0;
  let prefix = "";
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (byteLength + characterBytes > maximumBytes) break;
    prefix += character;
    byteLength += characterBytes;
  }
  return { value: prefix, truncated: true };
}

function boundRows(rows: readonly BrowserSandboxStatusRow[]): {
  rows: BrowserSandboxStatusRow[];
  truncated: boolean;
} {
  const bounded = rows.slice(0, MAX_ROWS).map((row) => ({
    label: truncateUtf8(row.label, MAX_ROW_FIELD_BYTES).value,
    value: truncateUtf8(row.value, MAX_ROW_FIELD_BYTES).value,
  }));
  const fieldWasTruncated = bounded.some(
    (row, index) => row.label !== rows[index]?.label || row.value !== rows[index]?.value,
  );
  return {
    rows: bounded,
    truncated: rows.length > MAX_ROWS || fieldWasTruncated,
  };
}

function serializeStatus(status: BrowserSandboxStatusV1): string {
  return `${JSON.stringify(status)}\n`;
}

function fitStatusDocument(status: BrowserSandboxStatusV1): BrowserSandboxStatusV1 {
  const candidate: BrowserSandboxStatusV1 = {
    ...status,
    rows: [...status.rows],
  };
  if (Buffer.byteLength(serializeStatus(candidate), "utf8") <= MAX_STATUS_DOCUMENT_BYTES) {
    return candidate;
  }

  const characters = Array.from(candidate.bodyText);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    candidate.bodyText = characters.slice(0, midpoint).join("");
    if (Buffer.byteLength(serializeStatus(candidate), "utf8") <= MAX_STATUS_DOCUMENT_BYTES) {
      low = midpoint;
    } else {
      high = midpoint - 1;
    }
  }
  candidate.bodyText = characters.slice(0, low).join("");
  candidate.bodyTextTruncated = candidate.bodyTextTruncated || low < characters.length;
  while (
    candidate.rows.length > 0 &&
    Buffer.byteLength(serializeStatus(candidate), "utf8") > MAX_STATUS_DOCUMENT_BYTES
  ) {
    candidate.rows.pop();
    candidate.rowsTruncated = true;
  }
  if (Buffer.byteLength(serializeStatus(candidate), "utf8") > MAX_STATUS_DOCUMENT_BYTES) {
    throw new Error("Unable to bound Chromium sandbox status document");
  }
  return candidate;
}

async function writeStatusAtomically(path: string, status: BrowserSandboxStatusV1): Promise<void> {
  if (!isAbsolute(path)) {
    throw new Error("PRODUCER_SANDBOX_STATUS_PATH must be an absolute path");
  }

  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(serializeStatus(fitStatusDocument(status)), "utf8");
    await handle.chmod(0o600);
    const metadata = await handle.stat();
    if (!metadata.isFile() || (metadata.mode & 0o777) !== 0o600) {
      throw new Error("sandbox status output is not a mode-0600 regular file");
    }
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

/**
 * Capture Chromium's own sandbox diagnostics from the exact Browser instance
 * that will later open the untrusted composition. The hook is deliberately
 * inert unless the caller supplies an output path.
 */
export async function captureBrowserSandboxStatus(
  browser: Browser,
  outputPath = process.env[BROWSER_SANDBOX_STATUS_PATH_ENV],
): Promise<void> {
  const path = outputPath?.trim();
  if (!path) return;

  const browserPid = browser.process()?.pid;
  if (!Number.isSafeInteger(browserPid) || browserPid === undefined || browserPid <= 0) {
    throw new Error("Unable to identify the launched Chromium process for sandbox status capture");
  }

  const page = await browser.newPage();
  try {
    await page.goto(STATUS_URL, { waitUntil: "domcontentloaded" });
    const captured = await page.evaluate((): CapturedSandboxPage => {
      const normalize = (value: string | null | undefined): string =>
        (value ?? "").replace(/\s+/g, " ").trim();
      const rows: BrowserSandboxStatusRow[] = [];

      for (const tableRow of document.querySelectorAll("tr")) {
        const cells = Array.from(tableRow.querySelectorAll("th, td"));
        if (cells.length < 2) continue;
        const label = normalize(cells[0]?.textContent);
        const value = normalize(
          cells
            .slice(1)
            .map((cell) => cell.textContent ?? "")
            .join(" "),
        );
        if (label && value) rows.push({ label, value });
      }

      for (const term of document.querySelectorAll("dt")) {
        const description = term.nextElementSibling;
        if (!description || description.tagName.toLowerCase() !== "dd") continue;
        const label = normalize(term.textContent);
        const value = normalize(description.textContent);
        if (label && value) rows.push({ label, value });
      }

      const bodyText = document.body?.innerText ?? "";
      if (rows.length === 0) {
        for (const line of bodyText.split(/\r?\n/)) {
          const match = /^\s*([^:]+):\s*(.+?)\s*$/.exec(line);
          if (!match) continue;
          const label = normalize(match[1]);
          const value = normalize(match[2]);
          if (label && value) rows.push({ label, value });
        }
      }

      return { bodyText, rows };
    });

    const bodyText = truncateUtf8(captured.bodyText, MAX_BODY_TEXT_BYTES);
    const rows = boundRows(captured.rows);
    await writeStatusAtomically(path, {
      schemaVersion: "hyperframes.chromium-sandbox.v1",
      browserPid,
      capturedAt: new Date().toISOString(),
      url: STATUS_URL,
      bodyText: bodyText.value,
      bodyTextTruncated: bodyText.truncated,
      rows: rows.rows,
      rowsTruncated: rows.truncated,
    });
  } finally {
    await page.close().catch(() => {});
  }
}

export const _truncateSandboxStatusUtf8ForTests = truncateUtf8;
export const _fitSandboxStatusDocumentForTests = fitStatusDocument;
