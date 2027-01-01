import { describe, expect, it } from "vitest";
import { commandDefinitions } from "./definitions.js";

describe("commandDefinitions", () => {
  // definitions.ts returns discord.js JSON payloads; options are only typed per option kind.
  const paperclip: any = commandDefinitions.find((command) => command.name === "paperclip");

  it("keeps the task create subcommand group unchanged", () => {
    const task = paperclip?.options?.find((option: any) => option.name === "task");
    expect(task).toMatchObject({ type: 2, name: "task" });
    expect(task?.options).toEqual([
      expect.objectContaining({ type: 1, name: "create" }),
    ]);
    const title = task?.options?.[0]?.options?.find((option: any) => option.name === "title");
    expect(title).toMatchObject({ type: 3, name: "title", required: true });
  });

  it("adds a top-level link subcommand with one required code option", () => {
    const link = paperclip?.options?.find((option: any) => option.name === "link");
    expect(link).toMatchObject({ type: 1, name: "link" });
    expect(link?.options).toHaveLength(1);
    expect(link?.options?.[0]).toMatchObject({
      type: 3,
      name: "code",
      required: true,
    });
  });
});
