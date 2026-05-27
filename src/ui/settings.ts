/**
 * Settings UI helpers backed by Pi TUI when interactive UI is available.
 */

import type { CrgConfig } from "../repo/config";

type NotifyLevel = "info" | "error" | "warn" | "success";

/** Minimal UI surface needed to open the settings panel. */
export interface CrgSettingsUiContext {
  ui: {
    notify(message: string, level: NotifyLevel): void;
    custom?<T>(factory: (...args: any[]) => unknown, options?: unknown): Promise<T>;
  };
}

/** Open SettingsList-based config editor, falling back to text summary outside TUI. */
export async function openSettingsUi(
  ctx: CrgSettingsUiContext,
  config: CrgConfig,
  onSave: (config: CrgConfig) => Promise<void>,
): Promise<void> {
  if (typeof ctx.ui.custom !== "function") {
    ctx.ui.notify(formatSettingsSummary(config), "info");
    return;
  }

  const [{ SettingsList }, { getSettingsListTheme }] = await Promise.all([
    import("@earendil-works/pi-tui"),
    import("@earendil-works/pi-coding-agent"),
  ]);

  let current = structuredClone(config);
  await ctx.ui.custom((_tui: unknown, _theme: unknown, _keybindings: unknown, done: () => void) => {
    const sync = (list: { updateValue(id: string, value: string): void }) => {
      for (const item of createSettingsItems(current)) list.updateValue(item.id, item.currentValue);
    };
    const handleChange = (id: string, value: string) => {
      current = updateConfigValue(current, id, value);
      sync(list);
      void onSave(current).catch((error) => ctx.ui.notify((error as Error).message, "error"));
    };
    const items = createSettingsItems(current);
    const list = new SettingsList(
      items,
      items.length + 2,
      getSettingsListTheme(),
      handleChange,
      done,
      {
        enableSearch: true,
      },
    );
    return list;
  });
}

function createSettingsItems(config: CrgConfig): Array<{
  id: string;
  label: string;
  description: string;
  currentValue: string;
  values: string[];
}> {
  return [
    booleanItem("enabled", "Enabled", "Enable graph review for this repo.", config.enabled),
    booleanItem(
      "autoInjectContext",
      "Auto-inject context",
      "Inject compact graph context for implement/debug/review prompts.",
      config.autoInjectContext,
    ),
    booleanItem(
      "autoUpdateAfterEdit",
      "Auto-update after edit",
      "Run debounced incremental graph update after edit/write tools.",
      config.autoUpdateAfterEdit,
    ),
    numberItem(
      "maxImpactDepth",
      "Impact depth",
      "BFS depth for impact radius.",
      config.maxImpactDepth,
      ["1", "2", "3", "4"],
    ),
    numberItem(
      "maxImpactNodes",
      "Impact node cap",
      "Maximum nodes returned by impact radius.",
      config.maxImpactNodes,
      ["100", "250", "500", "1000"],
    ),
    numberItem(
      "maxContextChars",
      "Context char cap",
      "Maximum chars in review/hidden context.",
      config.maxContextChars,
      ["10000", "25000", "50000", "100000"],
    ),
    booleanItem(
      "review.includeAiSlopChecks",
      "AI slop checks",
      "Include generated-code smell checklist in review prompt.",
      config.review.includeAiSlopChecks,
    ),
    booleanItem(
      "review.includeTestGaps",
      "Test gap checks",
      "Include test coverage gap checks in review prompt.",
      config.review.includeTestGaps,
    ),
  ];
}

function booleanItem(id: string, label: string, description: string, value: boolean) {
  return { id, label, description, currentValue: String(value), values: ["true", "false"] };
}

function numberItem(
  id: string,
  label: string,
  description: string,
  value: number,
  values: string[],
) {
  return { id, label, description, currentValue: String(value), values };
}

function updateConfigValue(config: CrgConfig, id: string, value: string): CrgConfig {
  const next = structuredClone(config);
  switch (id) {
    case "enabled":
    case "autoInjectContext":
    case "autoUpdateAfterEdit":
      return { ...next, [id]: value === "true" };
    case "maxImpactDepth":
    case "maxImpactNodes":
    case "maxContextChars":
      return { ...next, [id]: Number(value) };
    case "review.includeAiSlopChecks":
      next.review.includeAiSlopChecks = value === "true";
      return next;
    case "review.includeTestGaps":
      next.review.includeTestGaps = value === "true";
      return next;
    default:
      return next;
  }
}

function formatSettingsSummary(config: CrgConfig): string {
  return [
    "CRG settings UI unavailable in this runtime.",
    `enabled: ${config.enabled}`,
    `autoInjectContext: ${config.autoInjectContext}`,
    `autoUpdateAfterEdit: ${config.autoUpdateAfterEdit}`,
    `maxImpactDepth: ${config.maxImpactDepth}`,
    `maxImpactNodes: ${config.maxImpactNodes}`,
    `maxContextChars: ${config.maxContextChars}`,
  ].join("\n");
}
