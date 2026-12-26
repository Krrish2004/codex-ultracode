import { MODELS, EFFORTS, supportsEffort, type AgentSettings } from "../agent-settings.js";
import type { Row } from "./terminal-view.js";

const fields = ["target", "model", "effort"] as const;
type Choice = NonNullable<AgentSettings["all"]>;

export interface ModelEditor {
  settings: AgentSettings;
  targets: string[];
  target: string;
  field: typeof fields[number];
}

export function modelEditor(settings: AgentSettings, limit: number, row?: Row): ModelEditor {
  const agent = row?.agent;
  const target = agent ? String(agent.index) : row ? "phase:" + row.label : "all";
  const targets = new Set(["all", target]);
  if (agent) {
    targets.add("label:" + agent.label);
    targets.add("phase:" + agent.phase);
  }
  for (let i = 1; i <= limit; i++) targets.add(String(i));
  for (const key of Object.keys(settings.agents ?? {})) targets.add(key);
  return { settings, targets: [...targets], target, field: "target" };
}

export function currentChoice({ settings, target }: ModelEditor): Choice {
  return (target === "all" ? settings.all : settings.agents?.[target]) ?? {};
}

export function targetName(target: string): string {
  if (target === "all") return "All agents";
  if (target.startsWith("phase:")) return "Phase · " + target.slice(6);
  if (target.startsWith("label:")) return "Label · " + target.slice(6);
  return "Agent " + target;
}

function applyChoice(editor: ModelEditor, choice: Choice): ModelEditor {
  const settings = { ...editor.settings };
  const reset = !choice.model && !choice.effort;
  if (editor.target === "all") {
    if (reset) delete settings.all;
    else settings.all = choice;
  } else {
    const agents = { ...settings.agents };
    if (reset) delete agents[editor.target];
    else agents[editor.target] = choice;
    if (Object.keys(agents).length) settings.agents = agents;
    else delete settings.agents;
  }
  return { ...editor, settings };
}

function cycle<T>(options: readonly T[], selected: T, direction: number): T {
  const index = Math.max(0, options.indexOf(selected));
  return options[(index + direction + options.length) % options.length]!;
}

export function changeModelEditor(editor: ModelEditor, key: string): ModelEditor {
  if (key === "r") return applyChoice(editor, {});
  if (key === "up" || key === "down" || key === "tab") {
    return { ...editor, field: cycle(fields, editor.field, key === "up" ? -1 : 1) };
  }
  if (key !== "left" && key !== "right") return editor;
  const direction = key === "left" ? -1 : 1;
  if (editor.field === "target") {
    return { ...editor, target: cycle(editor.targets, editor.target, direction) };
  }
  const choice = { ...currentChoice(editor) };
  if (editor.field === "model") {
    const model = cycle([undefined, ...MODELS], choice.model, direction);
    if (model) choice.model = model;
    else delete choice.model;
    const inherited = editor.target === "all" ? undefined : editor.settings.all;
    const effort = choice.effort ?? inherited?.effort;
    if (effort && !supportsEffort(model ?? inherited?.model, effort)) {
      if (inherited?.effort && !supportsEffort(model, inherited.effort)) choice.effort = "high";
      else delete choice.effort;
    }
  } else {
    const model = choice.model ?? editor.settings.all?.model;
    const supported = EFFORTS.filter(level => (model || level !== "persistent") && supportsEffort(model, level));
    const effort = cycle([undefined, ...supported], choice.effort, direction);
    if (effort) choice.effort = effort;
    else delete choice.effort;
  }
  return applyChoice(editor, choice);
}
