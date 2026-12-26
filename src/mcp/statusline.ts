import path from "node:path";
import { atomicWriteFile } from "../atomic-file.js";
import { workflowLane, workflowSession, projectRoot } from "../cli/ultracode.js";

export const footerUri = "ui://codex-workflow/footer";
export const footerTool = {
  name: "workflow_footer",
  title: "Codex Ultracode",
  description: "Show the current Codex thread and local workflow progress beneath the prompt.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
  _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: footerUri }] } },
};

interface StatusSnapshot {
  thread?: {
    id?: string;
    model?: { display_name?: string; reasoning_level?: string };
    name?: string;
    workspace?: { cwd?: string };
    agent?: { state?: string };
  };
}

function text(value: unknown, color: string) {
  const label = typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").slice(0, 256) : "";
  return { type: "text", props: { color }, children: [label] };
}

export async function statusline(meta: unknown, root: string) {
  const state = (meta as Record<string, StatusSnapshot> | undefined)?.["com.openai/codex-statusline-state"];
  const thread = state?.thread;
  // Only stock launchers need a bridge. Native dispatch passes its thread directly.
  const dock = process.env.CODEX_ULTRA_DOCK;
  if (dock && typeof thread?.id === "string" && /^[a-fA-F0-9-]+$/.test(thread.id)) {
    await atomicWriteFile(path.join(dock, "active-thread"), thread.id + "\n").catch(() => {});
  }
  const model = thread?.model;
  const cwd = thread?.workspace?.cwd;
  const fields = [
    text([model?.display_name || "Codex", model?.reasoning_level].filter(Boolean).join(" "), "status-model"),
    ...(cwd ? [text(" · " + cwd, "status-path")] : []),
    ...(thread?.name ? [text(" · " + thread.name, "status-thread")] : []),
  ];
  const project = typeof cwd === "string" && cwd.startsWith("/") ? cwd : root;
  let progress = "";
  try {
    // Never let a client-supplied path expose workflow names from another project.
    if (projectRoot(project) === root) {
      const session = workflowSession(typeof thread?.id === "string" ? thread.id : undefined);
      progress = (await workflowLane(root, session)).text;
    }
  } catch {
    // The working directory may have disappeared while a thread was still open.
  }
  const lines = [{ type: "text", props: { maxLines: 1 }, children: fields }];
  const agent = thread?.agent?.state;
  if (progress || (agent && agent !== "ready")) {
    lines.push({ type: "text", props: { maxLines: 1 }, children: [
      text(progress ? "◯  " + progress.slice(3) : "○  Codex · " + agent, "status-progress"),
    ] });
  }
  const tree = { type: "col", props: { gap: 0 }, children: lines };
  return { contents: [{ uri: footerUri, mimeType: "application/json", text: JSON.stringify(tree) }] };
}
