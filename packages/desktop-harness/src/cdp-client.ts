import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";
import { AXNodeSchema, type AXNode } from "@openskydive/protocol";

const execFileAsync = promisify(execFile);

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface ScreenshotCaptureResult {
  imageBase64: string;
  imageMimeType: "image/jpeg" | "image/png";
  imageWidthPx: number;
  imageHeightPx: number;
}

export interface DomExtractionResult {
  nodes: AXNode[];
  title: string;
  url: string;
  viewportWidth: number;
  viewportHeight: number;
  deviceScaleFactor: number;
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function httpGetJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error(`CDP HTTP request timed out: ${url}`));
    });
  });
}

const KEY_CODE_MAP: Record<string, { key: string; code: string; windowsVirtualKeyCode: number }> = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
};

export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCommand>();
  private eventHandlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private readonly cdpPort: number;
  private readonly display: string;

  constructor(options: { cdpPort: number; display?: string }) {
    this.cdpPort = options.cdpPort;
    this.display = options.display ?? process.env.DISPLAY ?? ":1";
  }

  async listTargets(): Promise<CdpTargetInfo[]> {
    return httpGetJson<CdpTargetInfo[]>(`http://127.0.0.1:${this.cdpPort}/json`);
  }

  async connect(urlFilter?: string): Promise<CdpTargetInfo> {
    const targets = await this.listTargets();
    const target =
      targets.find(
        (t) =>
          t.type === "page" &&
          t.webSocketDebuggerUrl &&
          (!urlFilter || t.url.includes(urlFilter)),
      ) ?? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);

    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error(`No attachable Chrome page target found on CDP port ${this.cdpPort}`);
    }

    await this.connectWebSocket(target.webSocketDebuggerUrl);
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("DOM.enable");
    return target;
  }

  private connectWebSocket(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));

      ws.on("message", (raw: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            id?: number;
            result?: unknown;
            error?: { code: number; message: string };
            method?: string;
            params?: Record<string, unknown>;
          };

          if (typeof msg.id === "number") {
            const entry = this.pending.get(msg.id);
            if (entry) {
              clearTimeout(entry.timer);
              this.pending.delete(msg.id);
              if (msg.error) {
                entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
              } else {
                entry.resolve(msg.result ?? {});
              }
            }
          } else if (msg.method) {
            const listeners = this.eventHandlers.get(msg.method);
            if (listeners) {
              for (const fn of listeners) {
                fn(msg.params ?? {});
              }
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.on("close", () => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  onEvent(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventHandlers.get(method);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(method, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP client is not connected (method: ${method})`);
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      this.ws!.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async navigate(url: string, waitMs = 350): Promise<void> {
    await this.send("Page.navigate", { url });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate<string>("document.readyState");
        const href = await this.evaluate<string>("window.location.href");
        if (state === "complete" && (href === url || href.startsWith(url) || url === "about:blank")) {
          break;
        }
      } catch {
        // Execution context may be transitioning during navigation
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Evaluation failed";
      throw new Error(`CDP Runtime.evaluate exception: ${detail}`);
    }
    return res.result?.value as T;
  }

  async captureScreenshot(
    format: "jpeg" | "png" = "png",
    quality = 85,
  ): Promise<ScreenshotCaptureResult> {
    const metrics = await this.evaluate<{ width: number; height: number; dpr: number }>(
      `({ width: window.innerWidth || 1280, height: window.innerHeight || 800, dpr: window.devicePixelRatio || 1 })`,
    );
    const params: Record<string, unknown> = { format };
    if (format === "jpeg") {
      params.quality = quality;
    }
    const result = await this.send<{ data: string }>("Page.captureScreenshot", params);
    return {
      imageBase64: result.data,
      imageMimeType: format === "png" ? "image/png" : "image/jpeg",
      imageWidthPx: Math.round(metrics.width * metrics.dpr),
      imageHeightPx: Math.round(metrics.height * metrics.dpr),
    };
  }

  async extractAXNodes(): Promise<DomExtractionResult> {
    const raw = await this.evaluate<{
      title: string;
      url: string;
      viewportWidth: number;
      viewportHeight: number;
      deviceScaleFactor: number;
      nodes: Array<Record<string, unknown>>;
    }>(`(() => {
      const selector = [
        'button',
        'input',
        'textarea',
        'a[href]',
        '[role="button"]',
        '[role="checkbox"]',
        '[role="menuitem"]',
        '[role="tab"]',
        'select',
        '[contenteditable="true"]',
        '[contenteditable=""]'
      ].join(',');

      const elements = Array.from(document.querySelectorAll(selector));
      const nodes = [];
      let idx = 0;

      for (const el of elements) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) {
          continue;
        }
        if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight || rect.left > window.innerWidth) {
          continue;
        }

        const tag = el.tagName.toLowerCase();
        const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
        let role = el.getAttribute('role') || '';
        if (!role) {
          if (tag === 'button') role = 'button';
          else if (tag === 'a') role = 'link';
          else if (tag === 'textarea') role = 'textbox';
          else if (tag === 'select') role = 'combobox';
          else if (tag === 'input' && inputType === 'checkbox') role = 'checkbox';
          else if (tag === 'input' && (inputType === 'submit' || inputType === 'button')) role = 'button';
          else if (tag === 'input') role = 'textbox';
          else role = 'generic';
        }

        let labelText = el.getAttribute('aria-label') || '';
        if (!labelText && el.id) {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl && lbl.textContent) labelText = lbl.textContent.trim();
        }
        if (!labelText && (tag === 'button' || tag === 'a' || role === 'button')) {
          labelText = (el.innerText || el.textContent || '').trim();
        }
        if (!labelText) {
          labelText = el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.id || '';
        }

        let value = undefined;
        if (tag === 'input' && inputType === 'checkbox') {
          value = el.checked ? 'checked' : 'unchecked';
        } else if ('value' in el && typeof el.value === 'string' && el.value.length > 0) {
          value = el.value;
        } else if (el.isContentEditable) {
          value = (el.textContent || '').trim();
        }

        const enabled = !el.disabled && el.getAttribute('aria-disabled') !== 'true';
        const focused = document.activeElement === el;
        const actions = role === 'textbox' ? ['focus', 'setValue'] : role === 'checkbox' ? ['toggle'] : ['press'];

        nodes.push({
          id: el.id ? 'cdp-' + el.id : 'cdp-' + idx,
          role,
          title: labelText.slice(0, 140),
          value: value !== undefined ? String(value).slice(0, 200) : undefined,
          description: el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('href') || tag,
          enabled,
          focused,
          bounds: {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          actions,
          source: 'cdp',
        });
        idx++;
        if (nodes.length >= 160) break;
      }

      return {
        title: document.title || '',
        url: window.location.href || '',
        viewportWidth: window.innerWidth || 1280,
        viewportHeight: window.innerHeight || 800,
        deviceScaleFactor: window.devicePixelRatio || 1,
        nodes,
      };
    })()`);

    const nodes = raw.nodes.map((n) => AXNodeSchema.parse(n));
    return {
      nodes,
      title: raw.title,
      url: raw.url,
      viewportWidth: raw.viewportWidth,
      viewportHeight: raw.viewportHeight,
      deviceScaleFactor: raw.deviceScaleFactor,
    };
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.round(x),
      y: Math.round(y),
      button: "none",
    });
  }

  async click(
    x: number,
    y: number,
    button: "left" | "right" | "middle" = "left",
    clicks = 1,
  ): Promise<void> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    await this.moveMouse(rx, ry);
    for (let i = 1; i <= clicks; i++) {
      await this.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: rx,
        y: ry,
        button,
        clickCount: i,
      });
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: rx,
        y: ry,
        button,
        clickCount: i,
      });
    }
  }

  async drag(fromX: number, fromY: number, toX: number, toY: number, steps = 8): Promise<void> {
    await this.moveMouse(fromX, fromY);
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: Math.round(fromX),
      y: Math.round(fromY),
      button: "left",
      clickCount: 1,
    });
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(fromX + (toX - fromX) * t);
      const y = Math.round(fromY + (toY - fromY) * t);
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "left",
        buttons: 1,
      });
      await new Promise((r) => setTimeout(r, 12));
    }
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: Math.round(toX),
      y: Math.round(toY),
      button: "left",
      clickCount: 1,
    });
  }

  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Math.round(x),
      y: Math.round(y),
      deltaX,
      deltaY,
    });
  }

  async typeText(text: string, submit = false): Promise<void> {
    if (text.length > 0) {
      await this.send("Input.insertText", { text });
    }
    if (submit) {
      await this.hotkey(["Enter"]);
    }
  }

  async hotkey(keys: string[]): Promise<void> {
    let modifiers = 0;
    const primaryKeys: string[] = [];

    for (const rawKey of keys) {
      const lower = rawKey.toLowerCase();
      if (lower === "alt" || lower === "option") {
        modifiers |= 1;
      } else if (lower === "ctrl" || lower === "control") {
        modifiers |= 2;
      } else if (lower === "meta" || lower === "cmd" || lower === "command" || lower === "super") {
        modifiers |= 4;
      } else if (lower === "shift") {
        modifiers |= 8;
      } else {
        primaryKeys.push(rawKey);
      }
    }

    const keyName = primaryKeys[primaryKeys.length - 1] ?? keys[keys.length - 1];
    const mapped = KEY_CODE_MAP[keyName.toLowerCase()];
    const key = mapped?.key ?? keyName;
    const code = mapped?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key);
    const windowsVirtualKeyCode =
      mapped?.windowsVirtualKeyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    if (key.length === 1 && modifiers === 0) {
      await this.send("Input.dispatchKeyEvent", {
        type: "char",
        text: key,
        unmodifiedText: key,
        modifiers,
      });
    }
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
  }

  async xdotoolKey(keys: string[]): Promise<boolean> {
    try {
      const combo = keys
        .map((k) => {
          const lower = k.toLowerCase();
          if (lower === "cmd" || lower === "command" || lower === "meta") return "super";
          if (lower === "ctrl" || lower === "control") return "ctrl";
          if (lower === "enter") return "Return";
          if (lower === "esc") return "Escape";
          return k;
        })
        .join("+");
      await execFileAsync("xdotool", ["key", "--clearmodifiers", combo], {
        env: { ...process.env, DISPLAY: this.display },
        timeout: 3000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async xdotoolActiveWindowTitle(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("xdotool", ["getactivewindow", "getwindowname"], {
        env: { ...process.env, DISPLAY: this.display },
        timeout: 2000,
      });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once("close", () => resolve());
        ws.close();
      });
    }
  }
}
