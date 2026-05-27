/**
 * Interactive review finding actions for latest CRG review output.
 */

import { appendReviewFeedback } from "../review/feedback";

type NotifyLevel = "info" | "error" | "warn" | "success";

/** Minimal UI surface needed to open review action selector. */
export interface ReviewActionsUiContext {
  cwd?: string;
  ui: {
    notify(message: string, level: NotifyLevel): void;
    custom?<T>(factory: (...args: any[]) => unknown, options?: unknown): Promise<T>;
  };
}

/** Review finding subset consumed by action selector. */
export interface ReviewActionFinding {
  id?: string;
  severity?: string;
  title?: string;
  file?: string;
  type?: string;
}

/** Open SelectList to mark latest review findings as useful/false-positive/queued. */
export async function openReviewActionsUi(
  ctx: ReviewActionsUiContext,
  findings: ReviewActionFinding[],
): Promise<void> {
  if (findings.length === 0) {
    ctx.ui.notify("No CRG findings available for actions.", "info");
    return;
  }

  if (typeof ctx.ui.custom !== "function") {
    ctx.ui.notify(formatFindingActionsFallback(findings), "info");
    return;
  }

  const [{ SelectList }, { getSelectListTheme }] = await Promise.all([
    import("@earendil-works/pi-tui"),
    import("@earendil-works/pi-coding-agent"),
  ]);
  const items = findings.flatMap((finding, index) => {
    const id = finding.id ?? `finding-${index + 1}`;
    const title = finding.title ?? "Untitled finding";
    const prefix = `${finding.severity ?? "P?"} ${id}`;
    return [
      {
        value: `${id}:useful`,
        label: `${prefix} mark useful`,
        description: `${finding.file ?? "unknown file"} — ${title}`,
      },
      {
        value: `${id}:false-positive`,
        label: `${prefix} false positive`,
        description: title,
      },
      {
        value: `${id}:queue-fix`,
        label: `${prefix} queue fix`,
        description: "Prepare follow-up fix prompt; no file edits happen here.",
      },
    ];
  });

  await ctx.ui.custom(
    (_tui: { requestRender(): void }, _theme: unknown, _kb: unknown, done: () => void) => {
      const list = new SelectList(items, Math.min(12, items.length), getSelectListTheme());
      list.onSelect = (item: { value: string; label: string }) => {
        void recordAction(ctx, findings, item.value);
        ctx.ui.notify(`CRG review action recorded: ${item.value}`, "success");
        done();
      };
      list.onCancel = done;
      return list;
    },
  );
}

async function recordAction(
  ctx: ReviewActionsUiContext,
  findings: ReviewActionFinding[],
  value: string,
): Promise<void> {
  if (!ctx.cwd) return;
  const [findingId, action] = value.split(":") as [
    string,
    "useful" | "false-positive" | "queue-fix",
  ];
  const finding = findings.find(
    (candidate, index) => (candidate.id ?? `finding-${index + 1}`) === findingId,
  );
  await appendReviewFeedback(ctx.cwd, {
    findingId,
    action,
    severity: finding?.severity,
    type: finding?.type,
    file: finding?.file,
    title: finding?.title,
    createdAt: new Date().toISOString(),
  }).catch((error) => {
    ctx.ui.notify(`CRG feedback record failed: ${(error as Error).message}`, "warn");
  });
}

function formatFindingActionsFallback(findings: ReviewActionFinding[]): string {
  return [
    "CRG review actions UI unavailable in this runtime.",
    "Findings:",
    ...findings.map(
      (finding, index) =>
        `${index + 1}. ${finding.severity ?? "P?"} ${finding.id ?? "no-id"} ${finding.file ?? "unknown"} — ${finding.title ?? "Untitled"}`,
    ),
  ].join("\n");
}
