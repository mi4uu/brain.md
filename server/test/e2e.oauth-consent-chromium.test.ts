import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Subprocess } from "bun";
import { createApp, type AppHandle } from "../src/app";

// Chrome enforces the consent page's CSP form-action on the redirect that
// answers the form POST, Firefox and Safari do not. A unit test on the
// header cannot prove the browser follows the redirect, so this drives a
// real headless Chromium. Skipped when no Chromium binary is found; set
// CHROMIUM_BIN to point at one.

function findChromium(): string | null {
  const env = process.env.CHROMIUM_BIN;
  if (env && existsSync(env)) return env;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? (process.platform === "darwin"
    ? join(homedir(), "Library/Caches/ms-playwright")
    : join(homedir(), ".cache/ms-playwright"));
  if (!existsSync(cache)) return null;
  const dirs = readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse();
  for (const d of dirs) {
    for (const sub of readdirSync(join(cache, d))) {
      const bin = join(cache, d, sub, "chrome-headless-shell");
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

const chromium = findChromium();

class Cdp {
  private nextId = 1;
  private pending = new Map<number, (msg: { result?: unknown; error?: { message: string } }) => void>();
  private constructor(private ws: WebSocket) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      const cb = this.pending.get(msg.id);
      if (cb) {
        this.pending.delete(msg.id);
        cb(msg);
      }
    };
  }
  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(new Cdp(ws));
      ws.onerror = () => reject(new Error(`CDP connect failed: ${url}`));
    });
  }
  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result as T)));
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  close() {
    this.ws.close();
  }
}

let handle!: AppHandle;
let dir!: string;
let browser: Subprocess<"ignore", "ignore", "pipe"> | null = null;
let cdp: Cdp | null = null;
let cbServer: ReturnType<typeof Bun.serve> | null = null;
let appPort = 0;

beforeAll(async () => {
  if (!chromium) return;
  dir = await mkdtemp(join(tmpdir(), "brain-consent-chromium-"));
  handle = createApp({ vaultDir: dir, gitAutocommit: false });
  handle.app.listen({ port: 0, hostname: "127.0.0.1" });
  appPort = handle.app.server!.port!;
  await handle.app.handle(
    new Request("http://localhost/api/auth/set", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "correct-password" }),
    }),
  );
  // Different port on a different host name: a cross-origin redirect_uri,
  // like https://claude.ai/api/mcp/auth_callback is for the live server.
  cbServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("callback reached") });

  const args = [chromium, "--headless", "--remote-debugging-port=0", "--no-first-run", `--user-data-dir=${join(dir, ".chromium")}`];
  // Chromium refuses to start sandboxed as root (CI containers).
  if (process.getuid?.() === 0) args.push("--no-sandbox");
  browser = Bun.spawn([...args, "about:blank"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const reader = browser.stderr.getReader();
  let buf = "";
  let wsUrl = "";
  const deadline = Date.now() + 15_000;
  while (!wsUrl && Date.now() < deadline) {
    const timeout = Bun.sleep(deadline - Date.now()).then(() => ({ value: undefined, done: true }) as const);
    const { value, done } = await Promise.race([reader.read(), timeout]);
    if (done) break;
    buf += new TextDecoder().decode(value);
    wsUrl = buf.match(/DevTools listening on (ws:\/\/\S+)/)?.[1] ?? "";
  }
  reader.releaseLock();
  if (!wsUrl) throw new Error(`Chromium did not print a DevTools URL:\n${buf}`);
  cdp = await Cdp.open(wsUrl);
});

afterAll(async () => {
  cdp?.close();
  browser?.kill();
  await browser?.exited;
  cbServer?.stop(true);
  await handle?.app.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function evaluate(sessionId: string, expression: string): Promise<unknown> {
  const r = await cdp!.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  return r.result.value;
}

async function waitFor(sessionId: string, expression: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(sessionId, expression)) return true;
    } catch {
      // the execution context is torn down while navigating
    }
    await Bun.sleep(100);
  }
  return false;
}

describe.skipIf(!chromium)("consent page in Chromium", () => {
  test("Allow lands on the cross-origin redirect_uri with a code", async () => {
    const redirectUri = `http://127.0.0.1:${cbServer!.port}/cb`;
    const reg = await handle.app.handle(
      new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "chromium test", redirect_uris: [redirectUri] }),
      }),
    );
    const { client_id } = await reg.json();
    const verifier = "verifier-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const q = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirectUri,
      scope: "vault:read",
      state: "xyz",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: `http://localhost:${appPort}/mcp`,
    });
    const consentUrl = `http://localhost:${appPort}/oauth/authorize?${q}`;

    const { targetId } = await cdp!.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp!.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    await cdp!.send("Page.navigate", { url: consentUrl }, sessionId);
    expect(await waitFor(sessionId, `!!document.querySelector("button.allow")`)).toBe(true);

    await evaluate(sessionId, `document.getElementById("password").value = "correct-password"; document.querySelector("button.allow").click(); true`);
    const landed = await waitFor(sessionId, `location.href.startsWith(${JSON.stringify(redirectUri)})`);
    const href = String(await evaluate(sessionId, "location.href"));
    await cdp!.send("Target.closeTarget", { targetId });

    expect({ landed, href }).toMatchObject({ landed: true });
    const landedUrl = new URL(href);
    const expected = new URL(redirectUri);
    expect(landedUrl.origin + landedUrl.pathname).toBe(expected.origin + expected.pathname);
    const params = landedUrl.searchParams;
    expect(params.get("code")).toBeTruthy();
    expect(params.get("state")).toBe("xyz");
  }, 30_000);
});
