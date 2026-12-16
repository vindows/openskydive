import { afterEach, describe, expect, it } from "vitest";
import { startTargetAppsServer, type TargetAppsServerHandle } from "./target-apps-server.js";

describe("TargetAppsServer", () => {
  let handle: TargetAppsServerHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it("serves all 4 target desktop apps with expected titles", async () => {
    handle = await startTargetAppsServer(0);

    const routes: Array<[string, string]> = [
      ["/mail", "Skydive Mail — Inbox"],
      ["/tasks", "Skydive Tasks — Board"],
      ["/canvas", "Skydive Canvas Studio"],
      ["/vault", "1Password — Vault"],
    ];

    for (const [route, expectedTitle] of routes) {
      const res = await fetch(`${handle.url}${route}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<title>${expectedTitle}</title>`);
    }
  });

  it("persists mail send, draft delete, and task mutations via API", async () => {
    handle = await startTargetAppsServer(0);

    const addTaskRes = await fetch(`${handle.url}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Ship OpenSkydive M1", priority: "High" }),
    });
    const tasksState = (await addTaskRes.json()) as { items: Array<{ title: string }> };
    expect(tasksState.items.some((t) => t.title === "Ship OpenSkydive M1")).toBe(true);

    const sendRes = await fetch(`${handle.url}/api/mail/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: "alice@example.com", subject: "Skydive Demo", body: "Ready" }),
    });
    const mailState = (await sendRes.json()) as { sent: Array<{ to: string; subject: string }> };
    expect(mailState.sent).toHaveLength(1);
    expect(mailState.sent[0].to).toBe("alice@example.com");

    const delRes = await fetch(`${handle.url}/api/mail/drafts`, { method: "DELETE" });
    const afterDel = (await delRes.json()) as { drafts: unknown[] };
    expect(afterDel.drafts).toHaveLength(0);
  });

  it("includes the real animated transition trigger on /canvas for M2 frame-diff testing", async () => {
    handle = await startTargetAppsServer(0);
    const res = await fetch(`${handle.url}/canvas`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="trigger-animation-btn"');
    expect(html).toContain('id="canvas-anim-status"');
    expect(html).toContain("__TRIGGER_CANVAS_ANIMATION__");
  });
});
