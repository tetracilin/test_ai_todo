import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { hermesGatewayE2eAdapterConfig } from "./hermes-gateway-fixture";

// The classic task view's reply box is a rich editor with an overlaid prompt. This spec
// checks that real pointer clicks on it reach the editable, however it is located.

type Seed = {
  prefix: string;
  issueId: string;
};

async function expectOk(response: APIResponse) {
  const text = await response.text();
  expect(response.ok(), `${response.url()} failed ${response.status()}: ${text}`).toBe(true);
  return JSON.parse(text);
}

async function createReplyBoxSeed(request: APIRequestContext): Promise<Seed> {
  const company = await expectOk(await request.post("/api/companies", {
    data: { name: `Task reply box ${Date.now()}` },
  }));
  const agent = await expectOk(await request.post(`/api/companies/${company.id}/agents`, {
    data: {
      name: "Reply box agent",
      role: "qa",
      adapterType: "hermes_gateway",
      adapterConfig: hermesGatewayE2eAdapterConfig(),
    },
  }));
  const issue = await expectOk(await request.post(`/api/companies/${company.id}/issues`, {
    data: { title: "Verify the task reply box", status: "todo", assigneeAgentId: agent.id },
  }));
  return {
    prefix: company.issuePrefix ?? company.prefix ?? company.urlKey ?? "E2E",
    issueId: issue.id,
  };
}

// Assigning the issue to an agent wakes it, and every posted comment wakes it again. The
// thread reshuffles while the agent runs, so let the wake settle before typing (the reply
// box itself should survive the churn, but the typed draft is local until Send).
async function waitForAgentIdle(request: APIRequestContext, issueId: string) {
  await expect
    .poll(async () => {
      const issue = await expectOk(await request.get(`/api/issues/${issueId}`));
      const liveRuns = await expectOk(await request.get(`/api/issues/${issueId}/live-runs`));
      const liveCount = Array.isArray(liveRuns)
        ? liveRuns.length
        : Array.isArray(liveRuns?.runs)
          ? liveRuns.runs.length
          : 0;
      return Boolean(issue.executionRunId) || Boolean(issue.checkoutRunId) || liveCount > 0;
    }, { timeout: 45_000, intervals: [250, 500, 1000] })
    .toBe(false);
  // Let the client's run/comment queries finish re-rendering the thread.
  await new Promise((resolve) => setTimeout(resolve, 750));
}

// Every spec shares one server, so put the experimental flag back afterwards.
let restoreTaskChatRedesign: (() => Promise<void>) | null = null;

test.afterEach(async () => {
  await restoreTaskChatRedesign?.();
  restoreTaskChatRedesign = null;
});

async function useClassicTaskView(request: APIRequestContext) {
  const current = await expectOk(await request.get("/api/instance/settings/experimental"));
  if (current.enableTaskChatRedesign !== true) return;
  await expectOk(await request.patch("/api/instance/settings/experimental", {
    data: { enableTaskChatRedesign: false },
  }));
  restoreTaskChatRedesign = async () => {
    await expectOk(await request.patch("/api/instance/settings/experimental", {
      data: { enableTaskChatRedesign: true },
    }));
  };
}

test("classic task reply box accepts clicks and posts comments", async ({ page }) => {
  test.setTimeout(120_000);
  await useClassicTaskView(page.request);
  const seed = await createReplyBoxSeed(page.request);

  await page.goto(`/${seed.prefix}/issues/${seed.issueId}`);
  const composer = page.getByTestId("issue-chat-composer");
  await expect(composer).toBeVisible({ timeout: 30_000 });

  const replyBox = composer.getByRole("textbox");
  await expect(replyBox).toBeVisible();
  await expect(composer.getByRole("textbox", { name: "Reply" })).toBeVisible();
  await expect(replyBox).toHaveAttribute("placeholder", "Reply");

  const editable = composer.locator('[contenteditable="true"]');
  const send = composer.getByRole("button", { name: "Send" });

  async function sendAndExpectComment(text: string) {
    await expect(send).toBeEnabled({ timeout: 10_000 });
    await send.click();
    await expect
      .poll(async () => {
        const comments = await expectOk(await page.request.get(`/api/issues/${seed.issueId}/comments`));
        return (comments as Array<{ body: string }>).some((comment) => comment.body.includes(text));
      }, { timeout: 15_000 })
      .toBe(true);
    // Sent text leaves the editor and shows up in the thread.
    await expect(send).toBeDisabled();
    await expect(editable).toHaveText("");
    await expect(page.getByText(text).first()).toBeVisible();
  }

  await waitForAgentIdle(page.request, seed.issueId);
  await replyBox.click({ timeout: 10_000 });
  await expect(replyBox).toBeFocused();
  await page.keyboard.type("Reply box check via textbox role");
  await expect(replyBox).toContainText("Reply box check via textbox role");
  await sendAndExpectComment("Reply box check via textbox role");

  await waitForAgentIdle(page.request, seed.issueId);
  await editable.click({ timeout: 10_000 });
  await expect(editable).toBeFocused();
  await page.keyboard.type("Reply box check via contenteditable");
  await expect(editable).toContainText("Reply box check via contenteditable");
  await sendAndExpectComment("Reply box check via contenteditable");

  // Click where the visible prompt is drawn, with focus elsewhere first.
  await waitForAgentIdle(page.request, seed.issueId);
  await editable.blur();
  await expect(editable).not.toBeFocused();
  const prompt = composer.locator('[class*="_placeholder_"]');
  await expect(prompt, "reply box placeholder prompt is missing").toBeVisible();
  const box = await prompt.boundingBox();
  expect(box, "reply box placeholder prompt has no bounding box").not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect(editable).toBeFocused();
  await page.keyboard.type("typed from the prompt");
  await expect(editable).toContainText("typed from the prompt");
  await sendAndExpectComment("typed from the prompt");
});
