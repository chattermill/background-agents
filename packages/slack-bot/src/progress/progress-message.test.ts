import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SlackModule from "@open-inspect/shared/slack";
import { postMessage, updateMessage } from "@open-inspect/shared/slack";
import { extractAgentResponse } from "../completion/extractor";
import { closeThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { settleTurnProgress, updateTurnProgress } from "./progress-message";

vi.mock("@open-inspect/shared/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackModule>()),
  postMessage: vi.fn(),
  updateMessage: vi.fn(),
}));
vi.mock("../completion/extractor", () => ({ extractAgentResponse: vi.fn() }));

const turn = { sessionId: "session-1", messageId: "msg-1", channel: "C123", threadTs: "111.222" };

function memoryEnv(): Env {
  const store = new Map<string, string>();
  return {
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_KV: {
      get: vi.fn(async (key: string, type?: string) => {
        const value = store.get(key);
        if (value === undefined) return null;
        return type === "json" ? JSON.parse(value) : value;
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    },
  } as unknown as Env;
}

function toolCalls(...tools: string[]) {
  vi.mocked(extractAgentResponse).mockResolvedValue({
    toolCalls: tools.map((tool) => ({ tool, summary: `Used ${tool}` })),
  } as unknown as Awaited<ReturnType<typeof extractAgentResponse>>);
}

function planOf(mock: typeof postMessage | typeof updateMessage, call = 0) {
  const options = vi.mocked(mock).mock.calls[call]?.at(-1) as { blocks: unknown[] };
  return options.blocks[0] as { title: string; tasks: Array<{ title: string; status: string }> };
}

beforeEach(() => {
  vi.mocked(postMessage)
    .mockReset()
    .mockResolvedValue({ ok: true, channel: "C123", ts: "222.333" });
  vi.mocked(updateMessage).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(extractAgentResponse).mockReset();
});

describe("updateTurnProgress", () => {
  it("posts the progress message on the turn's first tool call, then edits it", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "Working on it: Exploring the code",
      expect.objectContaining({ thread_ts: "111.222" })
    );

    toolCalls("read", "edit");
    await updateTurnProgress(env, turn);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(updateMessage).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "222.333",
      "Working on it: Editing files",
      expect.anything()
    );
    expect(planOf(updateMessage).tasks.map((task) => task.status)).toEqual([
      "complete",
      "in_progress",
    ]);
  });

  it("does nothing in a thread closed to the session", async () => {
    const env = memoryEnv();
    await closeThreadSession(env, "C123", "111.222", "session-1");
    await updateTurnProgress(env, turn);
    expect(extractAgentResponse).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("never reopens a settled message, even when the turn ends mid-read", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    // The turn settles while this update is reading tool calls.
    vi.mocked(extractAgentResponse).mockImplementationOnce(async () => {
      toolCalls("read");
      await settleTurnProgress(env, turn, "done");
      return { toolCalls: [{ tool: "read", summary: "Used read" }] } as never;
    });
    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();
    expect(planOf(updateMessage).title).toBe("Finished");

    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();
  });

  it("never throws when the control plane read fails", async () => {
    vi.mocked(extractAgentResponse).mockRejectedValue(new Error("403"));
    await expect(updateTurnProgress(memoryEnv(), turn)).resolves.toBeUndefined();
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe("settleTurnProgress", () => {
  it("posts nothing for a turn that never posted progress", async () => {
    await settleTurnProgress(memoryEnv(), turn, "done");
    expect(extractAgentResponse).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it("shows how the turn ended, once", async () => {
    const env = memoryEnv();
    toolCalls("read", "bash");
    await updateTurnProgress(env, turn);

    await settleTurnProgress(env, turn, "stopped");
    await settleTurnProgress(env, turn, "done");

    expect(updateMessage).toHaveBeenCalledOnce();
    const plan = planOf(updateMessage);
    expect(plan.title).toBe("Stopped");
    expect(plan.tasks.at(-1)).toMatchObject({ title: "Running commands", status: "error" });
  });

  it("tries the final edit again when Slack refused it, without reopening the message", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    vi.mocked(updateMessage).mockResolvedValueOnce({ ok: false, error: "ratelimited" });

    await settleTurnProgress(env, turn, "done");
    // A late working edit stays out even though the final edit failed.
    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();

    await settleTurnProgress(env, turn, "done");
    await settleTurnProgress(env, turn, "done");
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(planOf(updateMessage, 1).title).toBe("Finished");
  });
});
