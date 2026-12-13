import { describe, expect, it, vi } from "vitest";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import type { Env } from "../types";
import { createStartingStatus } from "./blocks";

vi.mock("../activity-status", () => ({ setAgentSessionStatusBestEffort: vi.fn() }));

describe("starting status", () => {
  it("settles written() only once a slow processing write has landed", async () => {
    let land!: () => void;
    vi.mocked(setAgentSessionStatusBestEffort).mockImplementationOnce(
      () => new Promise<void>((resolve) => (land = resolve))
    );
    const status = createStartingStatus(() => {}, {} as Env, "C123");
    status.show("1.0", "fix login");

    let written = false;
    const done = status.written().then(() => (written = true));
    await Promise.resolve();
    expect(written).toBe(false);

    land();
    await done;
    expect(written).toBe(true);
  });

  it("settles at once when nothing was shown", async () => {
    const status = createStartingStatus(() => {}, {} as Env, "C123");
    await expect(status.written()).resolves.toBeUndefined();
  });
});
