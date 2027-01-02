import { describe, expect, it } from "vitest";
import { isBlobStorePath } from "../commands/client/zip.js";

describe("isBlobStorePath", () => {
  it("matches blobs/ entries at the archive root and under a package root", () => {
    expect(isBlobStorePath("blobs/4f2d1c9a")).toBe(true);
    expect(isBlobStorePath("paperclip-demo/blobs/4f2d1c9a")).toBe(true);
    expect(isBlobStorePath("tasks/pap-1/TASK.md")).toBe(false);
    expect(isBlobStorePath("blobs/nested/file")).toBe(false);
  });
});
