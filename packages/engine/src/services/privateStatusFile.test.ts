import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { writePrivateStatusFileAtomically } from "./privateStatusFile.js";

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hf-private-status-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("private atomic status files", () => {
  it("publishes complete mode-0600 UTF-8 contents", async () => {
    const outputPath = join(await makeTemporaryDirectory(), "status.json");

    await writePrivateStatusFileAtomically(outputPath, '{"ready":true}\n');

    expect(await readFile(outputPath, "utf8")).toBe('{"ready":true}\n');
    expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
  });

  it("keeps the previous status and removes its temp file when validation fails", async () => {
    const directory = await makeTemporaryDirectory();
    const outputPath = join(directory, "status.json");
    await writeFile(outputPath, "previous\n", "utf8");

    await expect(
      writePrivateStatusFileAtomically(outputPath, "replacement\n", async () => {
        throw new Error("invalid status file");
      }),
    ).rejects.toThrow("invalid status file");

    expect(await readFile(outputPath, "utf8")).toBe("previous\n");
    expect(await readdir(directory)).toEqual(["status.json"]);
  });
});
