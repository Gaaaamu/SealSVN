import packageMetadata from "../../package.json" with { type: "json" };

export const RUNTIME_PROTOCOL = 1;
export const RUNTIME_VERSION = packageMetadata.version;
export const RUNTIME_IDLE_MS = 1_500;
export const RUNTIME_FRAME_LIMIT = 32 * 1024 * 1024;

export type RuntimeClientKind = "agent" | "gui";
export type RuntimeMethod = "hello" | "tools/list" | "tools/call" | "gui/open" | "runtime/info" | "cancel";
export interface RuntimeRequest {
  id: number;
  method: RuntimeMethod;
  params?: unknown;
  generation?: string;
}
export interface RuntimeIdentity {
  protocol: number;
  version: string;
  pid: number;
  generation: string;
  clientId: string;
  readOnly: boolean;
}
export interface RuntimeResponse {
  id: number;
  result?: unknown;
  error?: { code: string; message: string };
}

export class RuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RuntimeError";
  }
}

export const AGENT_MUTATION_TOOLS = new Set([
  "commit_list_add", "commit_list_remove", "commit_message_set", "svn_add_exact",
]);
