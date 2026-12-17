import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const SettingsSchema = z.object({
  /** Default "provider/model" for newly created roles. */
  defaultProvider: z.string().default("claude/opus"),
  /** Default fix/regression loop limit for new projects. */
  defaultMaxLoops: z.number().int().min(1).max(20).default(5),
  /** Minutes without a finished turn before a running stage is flagged. */
  stageTimeoutMin: z.number().int().min(1).max(600).default(30),
  /** 0 disables the check. */
  budgetTokensPerRun: z.number().int().min(0).default(0),
  /** 0 disables the check. */
  budgetCostUsdPerRun: z.number().min(0).default(0),
  /** Pause the run instead of only warning when a budget is exceeded. */
  pauseOnBudget: z.boolean().default(false),
  /** Open the pm stage with a human gate on new projects. */
  requirePrdApproval: z.boolean().default(true),
  /** Keep runs/ and events/ out of git by writing .team-workflow/.gitignore. */
  gitignoreRuntimeState: z.boolean().default(true),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const settings = defineSettings({
  id: "general",
  scope: "host",
  version: 1,
  schema: SettingsSchema,
});

/**
 * View preferences remembered between visits (design spec §10-3). Kept in its own document so saving
 * one never conflicts with an edit in the settings form. Host scope is the only scope SDK 0.15.3 has,
 * so everyone using this daemon shares them.
 */
export const UiSettingsSchema = z.object({
  /** Team view layout. */
  teamView: z.enum(["card", "list"]).default("card"),
});
export type UiSettings = z.infer<typeof UiSettingsSchema>;

export const uiSettings = defineSettings({
  id: "ui",
  scope: "host",
  version: 1,
  schema: UiSettingsSchema,
});
