import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { IssueAttachment, IssueEvidenceRequirement } from "@paperclipai/shared";
import { issuesApi, type IssueEvidenceLink } from "@/api/issues";
import { issueEvidenceRequirementsApi } from "@/api/issueEvidenceRequirements";
import { issueTemplatesApi } from "@/api/issueTemplates";
import { queryKeys } from "@/lib/queryKeys";
import { IssueTemplateSelect } from "@/components/IssueTemplateSelect";

const ROW = "flex items-center gap-2 rounded-md border border-border bg-card/50 px-2 py-1.5 text-sm";
const SMALL = "text-(length:--text-micro)";

function statusText(item: IssueEvidenceRequirement): string {
  if (!item.required) return "Không bắt buộc";
  return item.filledCount >= item.minCount ? "Đủ" : `Còn thiếu ${item.minCount - item.filledCount}`;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="space-y-2 rounded-md border border-border bg-card/50 p-2.5" role="alert">
      <p className="text-sm text-destructive">{message}</p>
      <button type="button" className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent/50" onClick={onRetry}>Thử lại</button>
    </div>
  );
}

/** One select on a filed link or attachment: says which item it fills, or clears it. */
function AssignSelect({ issueId, kind, evidenceId, label, value, items }: {
  issueId: string; kind: "link" | "attachment"; evidenceId: string; label: string; value: string | null; items: IssueEvidenceRequirement[];
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState(value ?? "");
  useEffect(() => setSelected(value ?? ""), [value]);
  const mutation = useMutation({
    mutationFn: (requirementId: string | null) =>
      kind === "link" ? issueEvidenceRequirementsApi.assignLink(issueId, evidenceId, requirementId) : issueEvidenceRequirementsApi.assignAttachment(issueId, evidenceId, requirementId),
    onSuccess: () => {
      const keys = [queryKeys.issues.evidenceRequirements(issueId), queryKeys.issues.evidenceLinks(issueId), queryKeys.issues.attachments(issueId)];
      for (const key of keys) void queryClient.invalidateQueries({ queryKey: key });
    },
    // A refused change keeps the old value in the select.
    onError: () => setSelected(value ?? ""),
  });
  return (
    <div className="flex min-w-0 shrink-0 flex-col items-end gap-0.5">
      <select
        aria-label={label}
        className="max-w-full rounded-md border border-border bg-transparent px-2 py-1 text-xs outline-none"
        value={selected}
        disabled={mutation.isPending}
        onChange={(event) => { setSelected(event.target.value); mutation.mutate(event.target.value === "" ? null : event.target.value); }}
      >
        <option value="">Chưa gắn vào mục nào</option>
        {items.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
      {mutation.error ? (
        <p className={`${SMALL} text-destructive`} role="alert">
          {errorMessage(mutation.error, "Không gắn được hồ sơ này.")}
        </p>
      ) : null}
    </div>
  );
}

/** Picks a template for an Issue (PC-008). Applying the same template again only adds what is missing. */
function ApplyTemplatePanel({ companyId, issueId }: { companyId: string; issueId: string }) {
  const queryClient = useQueryClient();
  const [templateKey, setTemplateKey] = useState("");
  const templatesQuery = useQuery({
    queryKey: queryKeys.issueTemplates.list(companyId),
    queryFn: () => issueTemplatesApi.list(companyId),
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (key: string) => issueTemplatesApi.apply(issueId, key),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.issues.evidenceRequirements(issueId) }); },
  });
  if (templatesQuery.isError) {
    return <LoadError message={errorMessage(templatesQuery.error, "Không tải được danh sách mẫu.")} onRetry={() => void templatesQuery.refetch()} />;
  }
  return (
    <div className="space-y-2 rounded-md border border-border bg-card/50 p-2.5">
      <IssueTemplateSelect templates={templatesQuery.data ?? []} value={templateKey} onChange={setTemplateKey} disabled={mutation.isPending} noneLabel="Chọn mẫu" />
      <button
        type="button"
        className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent/50 disabled:opacity-50"
        disabled={!templateKey || mutation.isPending}
        onClick={() => mutation.mutate(templateKey)}
      >
        Áp dụng
      </button>
      {mutation.error ? (
        <p className={`${SMALL} text-destructive`} role="alert">{errorMessage(mutation.error, "Không áp dụng được mẫu.")}</p>
      ) : null}
    </div>
  );
}

/** The evidence list of an Issue (PC-007): which items are filed and which are missing, and which link or attachment fills each item. */
export function IssueEvidenceChecklist({ issueId, companyId }: { issueId: string; companyId: string }) {
  const [applyOpen, setApplyOpen] = useState(false);
  const requirements = useQuery({ queryKey: queryKeys.issues.evidenceRequirements(issueId), queryFn: () => issueEvidenceRequirementsApi.list(issueId) });
  const linksQuery = useQuery({ queryKey: queryKeys.issues.evidenceLinks(issueId), queryFn: () => issuesApi.listEvidenceLinks(issueId) });
  const attachmentsQuery = useQuery({ queryKey: queryKeys.issues.attachments(issueId), queryFn: () => issuesApi.listAttachments(issueId) });

  const retry = () => {
    if (requirements.isError) void requirements.refetch();
    if (linksQuery.isError) void linksQuery.refetch();
    if (attachmentsQuery.isError) void attachmentsQuery.refetch();
  };
  const applySection = (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <h3 className="text-sm font-semibold">Hồ sơ bắt buộc</h3>
        <button
          type="button"
          className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent/50"
          onClick={() => setApplyOpen((open) => !open)}
        >
          Áp dụng mẫu
        </button>
      </div>
      {applyOpen ? <ApplyTemplatePanel companyId={companyId} issueId={issueId} /> : null}
    </div>
  );
  const errorSection = (message: string) => (
    <section className="space-y-2">
      <h3 className="px-1 text-sm font-semibold">Hồ sơ bắt buộc</h3>
      <LoadError message={message} onRetry={retry} />
    </section>
  );

  // A failed load must not look like an Issue without requirements or without files.
  if (requirements.isError) return errorSection(errorMessage(requirements.error, "Không tải được danh sách hồ sơ bắt buộc."));
  const items = requirements.data?.items ?? [];
  if (items.length === 0) return <section className="space-y-2">{applySection}</section>;
  if (linksQuery.isError || attachmentsQuery.isError) {
    const error = linksQuery.isError ? linksQuery.error : attachmentsQuery.error;
    return errorSection(errorMessage(error, "Không tải được danh sách tệp hồ sơ."));
  }
  const links = linksQuery.data ?? [];
  const attachments = attachmentsQuery.data ?? [];
  const itemIds = new Set(items.map((item) => item.id));
  const orphan = (requirementId?: string | null) => !(requirementId && itemIds.has(requirementId));
  const orphanLinks = links.filter((link) => orphan(link.requirementId));
  const orphanAttachments = attachments.filter((attachment) => orphan(attachment.requirementId));
  const rows = (itemLinks: IssueEvidenceLink[], itemAttachments: IssueAttachment[], requirementId: string | null) => (
    <ul className="space-y-1">
      {itemLinks.map((link) => (
        <li key={link.id} className={ROW}>
          <span className="min-w-0 flex-1 truncate">{link.displayTitle?.trim() || link.externalId}</span><AssignSelect issueId={issueId} kind="link" evidenceId={link.id} label={link.displayTitle?.trim() || link.externalId} value={requirementId} items={items} />
        </li>
      ))}
      {itemAttachments.map((attachment) => (
        <li key={attachment.id} className={ROW}>
          <span className="min-w-0 flex-1 truncate">{attachment.originalFilename?.trim() || attachment.id}</span><AssignSelect issueId={issueId} kind="attachment" evidenceId={attachment.id} label={attachment.originalFilename?.trim() || attachment.id} value={requirementId} items={items} />
        </li>
      ))}
    </ul>
  );
  return (
    <section className="space-y-2">
      {applySection}
      <ul className="space-y-2">
        {items.map((item) => {
          const itemLinks = links.filter((link) => link.requirementId === item.id); const itemAttachments = attachments.filter((attachment) => attachment.requirementId === item.id);
          return (
            <li key={item.id} className="space-y-1.5 rounded-md border border-border bg-card/50 p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 text-sm font-medium">{item.label}</span>
                <span className={`${SMALL} text-muted-foreground`}>{item.filledCount}/{item.minCount}</span>
                <span className={`${SMALL} font-medium ${item.missing ? "text-destructive" : "text-muted-foreground"}`}>{statusText(item)}</span>
                {item.phase === "before_start" ? (
                  <span className="rounded-full border border-border px-1.5 py-0.5 text-(length:--text-nano) text-muted-foreground">Cần trước khi bắt đầu</span>
                ) : null}
              </div>
              {itemLinks.length > 0 || itemAttachments.length > 0 ? rows(itemLinks, itemAttachments, item.id) : null}
            </li>
          );
        })}
      </ul>
      {orphanLinks.length > 0 || orphanAttachments.length > 0 ? (
        <div className="space-y-1">
          <p className={`px-1 ${SMALL} font-medium text-muted-foreground`}>Chưa gắn vào mục nào</p>
          {rows(orphanLinks, orphanAttachments, null)}
        </div>
      ) : null}
    </section>
  );
}
