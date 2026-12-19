import { z } from "zod";

export const HARNESS_IDS = ["opencode", "claude", "codex"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export const DEFAULT_HARNESS: HarnessId = "opencode";
export const harnessIdSchema = z.enum(HARNESS_IDS);
