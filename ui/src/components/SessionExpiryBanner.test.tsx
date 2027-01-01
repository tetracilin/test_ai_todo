// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionExpiryBanner } from "./SessionExpiryBanner";

const mockGetSession = vi.hoisted(() => vi.fn());

vi.mock("../api/auth", () => ({
  authApi: { getSession: mockGetSession },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const END = new Date("2026-12-31T16:00:00.000Z").getTime();
const MINUTE = 60 * 1000;

function sessionEndingAt(expiresAt: number) {
  return {
    session: { id: "paperclip:session:user-1", userId: "user-1", expiresAt: new Date(expiresAt) },
    user: { id: "user-1", email: "jane@example.com", name: "Jane Example", image: null },
  };
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date(END - 60 * MINUTE));
  mockGetSession.mockResolvedValue(sessionEndingAt(END));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  mockGetSession.mockReset();
  vi.useRealTimers();
});

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function renderBanner() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <SessionExpiryBanner />
      </QueryClientProvider>,
    );
  });
  await settle();
  await settle();
  return container;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

describe("SessionExpiryBanner", () => {
  it("stays hidden before the 10 minute mark and appears after it", async () => {
    const node = await renderBanner();

    expect(node.textContent).not.toContain("login ends");
    expect(mockGetSession).toHaveBeenCalledTimes(1);

    // 11 minutes before the end: still outside the warning window.
    await advance(49 * MINUTE);
    expect(node.textContent).not.toContain("login ends");

    // 9 minutes before the end: inside the warning window.
    await advance(2 * MINUTE);
    expect(node.textContent).toContain("login ends");
    expect(node.textContent).toContain("Save your work now");

    // The end time comes from the session payload; no extra request per minute.
    expect(mockGetSession).toHaveBeenCalledTimes(1);
  });

  it("closes the banner for the rest of that session", async () => {
    vi.setSystemTime(new Date(END - 9 * MINUTE));
    const node = await renderBanner();
    expect(node.textContent).toContain("login ends");

    const close = node.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(close).toBeTruthy();
    await act(async () => {
      close?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(node.textContent).not.toContain("login ends");

    await advance(2 * MINUTE);
    expect(node.textContent).not.toContain("login ends");
  });

  it("disappears once the login has ended", async () => {
    vi.setSystemTime(new Date(END - 9 * MINUTE));
    const node = await renderBanner();
    expect(node.textContent).toContain("login ends");

    await advance(10 * MINUTE);
    expect(node.textContent).not.toContain("login ends");
  });

  it("shows right away after the computer wakes past the 10 minute mark", async () => {
    const node = await renderBanner();
    expect(node.textContent).not.toContain("login ends");

    // Sleep: wall clock jumps forward while no timer ran.
    vi.setSystemTime(new Date(END - 5 * MINUTE));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(node.textContent).toContain("login ends");
    expect(mockGetSession).toHaveBeenCalledTimes(1);
  });
});
