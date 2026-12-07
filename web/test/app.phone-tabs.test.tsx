import { describe, expect, test, beforeEach } from "bun:test";
import { render, screen, waitFor } from "@testing-library/react";

// App fetches tree, git status, meta and notes on mount; answer each with a minimal payload.
const replies: Record<string, unknown> = {
  "/api/tree": { folders: [], notes: [] },
  "/api/git/status": { enabled: false, head: null, branch: null, dirty: false, lastCommit: null, autocommit: { enabled: false, debounceMs: 0 } },
  "/api/meta": { version: 1, icons: {}, colors: {} },
  "/api/aliases": {},
  "/api/properties": [],
  "/api/auth/status": { configured: false, authenticated: true },
  "/api/auth/config": { password: false, providers: [] },
  "/api/tasks": [],
  "/api/tags": [],
  "/api/settings": { version: 1, bookmarks: [], dailyDir: "daily", git: { autocommit: false, debounceMs: 0 } },
};
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://x");
  const body = replies[url.pathname] ?? { commits: [], content: "", revision: "r", mtime: 0, backlinks: [], hits: [], entries: [], changes: [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

function setViewport(phone: boolean) {
  const width = phone ? 600 : 1200;
  window.innerWidth = width;
  window.matchMedia = ((query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    const matches = m ? width <= Number(m[1]) : false;
    return { matches, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false } as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
}

describe("App phone tabs follow the saved desktop layout", () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = "";
  });

  test("phone width with saved preview layout shows the Preview tab", async () => {
    localStorage.setItem("brain.desktopView", JSON.stringify("preview"));
    setViewport(true);
    window.location.hash = "#/note/a.md";
    const { App } = await import("../src/App");
    render(<App />);
    await waitFor(() => expect(screen.queryByRole("tab", { name: /preview/i })).not.toBeNull());
    expect(screen.getByRole("tab", { name: /preview/i }).getAttribute("data-state")).toBe("active");
  });

  test("phone width with saved editor layout shows the Edit tab", async () => {
    localStorage.setItem("brain.desktopView", JSON.stringify("edit"));
    setViewport(true);
    window.location.hash = "#/note/a.md";
    const { App } = await import("../src/App");
    render(<App />);
    await waitFor(() => expect(screen.queryByRole("tab", { name: /edit/i })).not.toBeNull());
    expect(screen.getByRole("tab", { name: /edit/i }).getAttribute("data-state")).toBe("active");
  });
});
