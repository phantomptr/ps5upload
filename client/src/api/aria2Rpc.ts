import { engineFetch } from "../lib/engineFetch";
import { getEngineUrl } from "../state/engine";

export interface Aria2TrackedItem {
  gid: string;
  filename: string;
  list_id: string | null;
  error: string | null;
}

export interface Aria2RpcStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  rpc_url: string;
  has_secret: boolean;
  console: string | null;
  install: boolean;
  drive: string | null;
  download_dir: string | null;
  default_download_dir: string;
  cleanup_after_install: boolean;
  batch_ms: number;
  last_error: string | null;
  items: Aria2TrackedItem[];
}

export interface Aria2RpcUpdate {
  enabled?: boolean;
  port?: number;
  secret?: string;
  clear_secret?: boolean;
  console?: string;
  install?: boolean;
  drive?: string;
  download_dir?: string;
  cleanup_after_install?: boolean;
  batch_ms?: number;
}

async function req<T>(init?: RequestInit): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}/api/aria2-rpc`, init);
  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Non-JSON error body; fall back to raw text below.
    }
  }
  if (!res.ok) {
    const msg =
      (typeof data?.error === "string" && data.error) ||
      text ||
      `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as unknown as T;
}

export const aria2RpcApi = {
  get: () => req<Aria2RpcStatus>(),
  update: (body: Aria2RpcUpdate) =>
    req<Aria2RpcStatus>({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
};
