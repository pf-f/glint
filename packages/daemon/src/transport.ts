import WebSocket from "ws";
import { randomUUID } from "node:crypto";

export function hostRequestTimeout(method: string, params: unknown) {
  const p =
    params && typeof params === "object"
      ? (params as Record<string, unknown>)
      : {};
  if (
    method === "gateway.forward" &&
    typeof p.method === "string" &&
    p.method !== method
  )
    return hostRequestTimeout(p.method, p.params);
  if (method === "parallel.probe" && p.forceRefresh === true) return 240_000;
  // A first SSH setup may download and copy a portable runtime before opening the tunnel.
  if (method === "host.bootstrapAndConnect") return 360_000;
  // Includes binary discovery, official pricing and the bounded native catalogue handshake.
  return (method === "provider.listModels" || method === "task.create") &&
    p.providerId === "opencode" &&
    !p.cachedOnly
    ? 180_000
    : 120_000;
}

export class HostConnection {
  ws: WebSocket;
  latencyMs?: number;
  private heartbeat?: NodeJS.Timeout;
  private pending = new Map<
    string,
    {
      resolve: (r: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  constructor(
    port: number,
    remotePort: number,
    onEvent: (method: string, params: any) => void,
    onClose: () => void,
  ) {
    this.ws = new WebSocket("ws://127.0.0.1:" + port + "/rpc", {
      headers: { Host: "127.0.0.1:" + remotePort },
      maxPayload: 48 * 1024 * 1024,
      handshakeTimeout: 5000,
    });
    this.ws.on("error", () => {});
    this.ws.on("message", (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m.id !== undefined) {
        const item = this.pending.get(m.id);
        if (!item) return;
        this.pending.delete(m.id);
        clearTimeout(item.timer);
        if (m.error)
          item.reject(
            Object.assign(new Error(m.error.message || "RPC error"), {
              code: m.error.data?.errorCode,
              hint: m.error.data?.hint,
            }),
          );
        else item.resolve(m.result);
      } else if (m.method) onEvent(m.method, m.params);
    });
    this.ws.on("close", () => {
      clearInterval(this.heartbeat);
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(Error("ERR_HOST_DISCONNECTED"));
      }
      this.pending.clear();
      onClose();
    });
  }
  async hello(token: string) {
    if (this.ws.readyState !== WebSocket.OPEN)
      await new Promise<void>((resolve, reject) => {
        this.ws.once("open", resolve);
        this.ws.once("error", reject);
        this.ws.once("close", () => reject(Error("ERR_HOST_DISCONNECTED")));
      });
    const start = performance.now();
    const result = await this.call("system.hello", {
      token,
      protocolVersion: 1,
      clientName: "glint-gateway",
      gatewayEnvelope: true,
      subscribeAllInbox: true,
    });
    this.latencyMs = Math.round(performance.now() - start);
    this.heartbeat = setInterval(() => {
      const began = performance.now();
      void this.call("system.ping", { ts: Date.now() }, 5000).then(
        () => {
          this.latencyMs = Math.round(performance.now() - began);
        },
        () => this.ws.terminate(),
      );
    }, 10000);
    this.heartbeat.unref();
    return result;
  }
  call(
    method: string,
    params: unknown = {},
    timeout = hostRequestTimeout(method, params),
  ): Promise<any> {
    if (this.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(Error("ERR_HOST_DISCONNECTED"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("ERR_RPC_TIMEOUT: " + method));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        (e) => {
          if (e) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(e);
          }
        },
      );
    });
  }
  close() {
    this.ws.close();
  }
}
