import { describe, expect, it } from "vitest";
import { UiSettingsSchema } from "./settings";

describe("view preferences", () => {
  it("default to the card layout", () => {
    expect(UiSettingsSchema.parse({})).toEqual({ teamView: "card" });
  });

  it("keep a saved layout and reject unknown ones", () => {
    expect(UiSettingsSchema.parse({ teamView: "list" }).teamView).toBe("list");
    expect(UiSettingsSchema.safeParse({ teamView: "grid" }).success).toBe(false);
  });
});
