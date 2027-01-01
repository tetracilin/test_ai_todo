import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import type { CompanyArtifact } from "../api/artifacts";
import { DocumentPanelFileTree } from "./DocumentPanelFileTree";
import { DocumentPanelTabs } from "./DocumentPanelTabs";
import { DocumentPanelEditor, DocumentPanelNewDocument, type DocumentPanelSubject, type SavedPanelDocument } from "./DocumentPanelEditor";
import type { MentionOption } from "./MarkdownEditor";
import { ResizablePropertiesPanel } from "./PropertiesPanel";
import { useOptionalPanel } from "../context/PanelContext";
import { Button } from "@/components/ui/button";

export interface DocumentPanelIssue { id: string; identifier?: string | null; title?: string | null }
export interface DocumentPanelDocumentRef { id: string; key: string; title: string | null; updatedAt?: Date | string }

/** Task attachment a row asks the panel to open in the editor. */
export interface DocumentPanelAttachmentRef {
  id: string;
  originalFilename?: string | null;
  contentType?: string | null;
  contentPath: string;
  openPath?: string | null;
  downloadPath?: string | null;
}

/** A delivery from the task page: open a document row, an attachment or a blank document in its own tab. */
export type DocumentPanelRequest =
  | { nonce: number; kind: "document"; document: DocumentPanelDocumentRef }
  | { nonce: number; kind: "attachment"; attachment: DocumentPanelAttachmentRef }
  | { nonce: number; kind: "new-document" };

/** Header key of the panel for a request: document key, attachment file name, or "new". */
export function panelRequestKey(request: DocumentPanelRequest | null): string | null {
  if (!request) return null;
  if (request.kind === "document") return request.document.key;
  if (request.kind === "attachment") return request.attachment.originalFilename ?? "attachment";
  return "new";
}

/** Company artifact of a task document, with the file tree's id so both places share one tab. */
export function documentPanelArtifact(document: DocumentPanelDocumentRef, issue: DocumentPanelIssue): CompanyArtifact {
  const updatedAt = document.updatedAt instanceof Date ? document.updatedAt.toISOString() : document.updatedAt ?? "";
  return { id: `document:${document.id}`, source: "document", mediaKind: "document", title: document.title ?? document.key, previewText: null, contentType: "text/markdown", contentPath: null, openPath: null, downloadPath: null, issue: { id: issue.id, identifier: issue.identifier ?? issue.id, title: issue.title ?? "" }, project: null, createdByAgent: null, updatedAt, href: "" };
}

/** Company artifact of a task attachment, with the file tree's id so both places share one tab. */
export function attachmentPanelArtifact(attachment: DocumentPanelAttachmentRef, issue: DocumentPanelIssue): CompanyArtifact {
  const contentPath = attachment.contentPath;
  return { id: `attachment:${attachment.id}`, source: "attachment", mediaKind: "file", title: attachment.originalFilename ?? "Attachment", previewText: null, contentType: attachment.contentType ?? null, contentPath, openPath: attachment.openPath ?? contentPath, downloadPath: attachment.downloadPath ?? `${contentPath}?download=1`, issue: { id: issue.id, identifier: issue.identifier ?? issue.id, title: issue.title ?? "" }, project: null, createdByAgent: null, updatedAt: "", href: "" };
}

type DocumentPanelTab =
  | { kind: "artifact"; id: string; title: string; artifact: CompanyArtifact } | { kind: "new-document"; id: string; title: string };

export interface DocumentPopoverPanelProps {
  documentKey: string | null;
  /** Adds or selects a tab each time a new request arrives. */
  request?: DocumentPanelRequest | null;
  /** Task (or case) the panel shows; supplies the issue of documents opened from a row and of new documents. */
  issue?: DocumentPanelIssue | null;
  /** Document API of the page (task or case subject); defaults to the task documents API. */
  subject?: DocumentPanelSubject | null;
  mentions?: MentionOption[];
  imageUploadHandler?: (file: File) => Promise<string>;
  onDocumentSaved?: (document: SavedPanelDocument) => void;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  companyId?: string | null;
  projectId?: string | null;
  /** Ids of open files with unsaved changes (set by the editors). Closing them asks for confirmation. */
  unsavedIds?: ReadonlySet<string>;
}

export const DOCUMENT_PANEL_SLOT_ID = "document-panel-slot";
const DISCARD_MESSAGE = "This document has unsaved changes. Close it and lose them?";

/**
 * Right-side document workspace: a docked, resizable panel (no modal overlay,
 * no focus trap) so the task stays visible and usable; the file tree collapses.
 */
export function DocumentPopoverPanel({ documentKey, request, issue, subject, mentions, imageUploadHandler, onDocumentSaved, onClose, returnFocusRef, companyId, projectId, unsavedIds: externalUnsavedIds }: DocumentPopoverPanelProps) {
  const open = documentKey !== null;
  const setDocumentPanelOpen = useOptionalPanel()?.setDocumentPanelOpen;
  useEffect(() => {
    if (!open) return;
    setDocumentPanelOpen?.(true); return () => setDocumentPanelOpen?.(false);
  }, [open, setDocumentPanelOpen]);
  const [fileTreeOpen, setFileTreeOpen] = useState(true);
  const [editorDirtyIds, setEditorDirtyIds] = useState<ReadonlySet<string>>(new Set());
  const onDirtyChange = useCallback((id: string, dirty: boolean) => {
    setEditorDirtyIds((current) => {
      if (current.has(id) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const unsavedIds = useMemo(
    () => (externalUnsavedIds ? new Set([...externalUnsavedIds, ...editorDirtyIds]) : editorDirtyIds),
    [externalUnsavedIds, editorDirtyIds],
  );
  const [openTabs, setOpenTabs] = useState<DocumentPanelTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const lastRequestNonceRef = useRef<number | null>(null);
  const newDocumentCountRef = useRef(0);
  useEffect(() => {
    if (!request || lastRequestNonceRef.current === request.nonce) return;
    lastRequestNonceRef.current = request.nonce;
    if (request.kind === "new-document") {
      const number = (newDocumentCountRef.current += 1);
      const id = `new-document:${number}`;
      setOpenTabs((tabs) => [...tabs, { kind: "new-document", id, title: number === 1 ? "New document" : `New document ${number}` }]);
      setActiveId(id);
      return;
    }
    const artifact = request.kind === "document"
      ? documentPanelArtifact(request.document, issue ?? { id: "" })
      : attachmentPanelArtifact(request.attachment, issue ?? { id: "" });
    setOpenTabs((tabs) => (tabs.some((tab) => tab.id === artifact.id) ? tabs : [...tabs, { kind: "artifact", id: artifact.id, title: artifact.title, artifact }]));
    setActiveId(artifact.id);
  }, [issue, request]);
  function handleNewDocumentCreated(tabId: string, saved: SavedPanelDocument) {
    const artifact = documentPanelArtifact(saved, issue ?? { id: "" });
    setOpenTabs((tabs) =>
      tabs.some((tab) => tab.kind === "artifact" && tab.id === artifact.id)
        ? tabs.filter((tab) => tab.id !== tabId)
        : tabs.map((tab) => (tab.id === tabId ? { kind: "artifact" as const, id: artifact.id, title: artifact.title, artifact } : tab)),
    );
    setActiveId(artifact.id);
    onDocumentSaved?.(saved);
  }
  function closeTab(id: string): boolean {
    if (unsavedIds?.has(id) && !window.confirm(DISCARD_MESSAGE)) return false;
    const index = openTabs.findIndex((tab) => tab.id === id);
    const remaining = openTabs.filter((tab) => tab.id !== id);
    setOpenTabs(remaining);
    if (id === activeId) setActiveId((remaining[index] ?? remaining[index - 1] ?? null)?.id ?? null);
    return true;
  }
  function handleClose() {
    if (openTabs.some((tab) => unsavedIds?.has(tab.id)) && !window.confirm(DISCARD_MESSAGE)) return;
    setOpenTabs([]); setActiveId(null); onClose(); returnFocusRef?.current?.focus();
  }
  const hasDirtyTab = openTabs.some((tab) => unsavedIds?.has(tab.id));
  useEffect(() => {
    if (!open || !hasDirtyTab) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = DISCARD_MESSAGE; };
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
      const next = new URL(anchor.href, window.location.href); if (next.origin !== window.location.origin || next.href === window.location.href || window.confirm(DISCARD_MESSAGE)) return;
      event.preventDefault(); event.stopPropagation();
    };
    window.addEventListener("beforeunload", onBeforeUnload); document.addEventListener("click", onClick, true);
    return () => { window.removeEventListener("beforeunload", onBeforeUnload); document.removeEventListener("click", onClick, true); };
  }, [open, hasDirtyTab]);
  if (!open) return null;
  const activeTab = openTabs.find((tab) => tab.id === activeId);
  const header = (
    <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
      <span className="truncate text-sm font-medium">{activeTab?.title ?? documentKey} document</span><div className="flex items-center gap-1">
        <Button variant="ghost" size="icon-xs" className="size-7" title={fileTreeOpen ? "Hide file tree" : "Show file tree"} aria-label={fileTreeOpen ? "Hide file tree" : "Show file tree"} aria-expanded={fileTreeOpen} onClick={() => setFileTreeOpen((open) => !open)}>{fileTreeOpen ? <PanelLeftClose className="h-3.5 w-3.5" /> : <PanelLeftOpen className="h-3.5 w-3.5" />}</Button>
        <Button variant="ghost" size="icon-xs" className="size-7" title="Close document panel" aria-label="Close document panel" onClick={handleClose}><X className="h-4 w-4" /></Button>
      </div>
    </div>
  );
  const panel = (
    <ResizablePropertiesPanel panelVisible setPanelVisible={() => {}} header={header} mobileFullScreen storageKey="documentPanel.width" defaultWidth={480}
      ariaLabel={`${documentKey} document panel`} panelTestId="document-popover-panel" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); handleClose(); } }}>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {fileTreeOpen ? <section aria-label="File tree" data-testid="document-panel-file-tree" className="max-h-48 min-h-0 min-w-0 shrink-0 overflow-auto border-b border-border p-3 text-sm text-muted-foreground md:max-h-none md:w-56 md:border-b-0 md:border-r">
            <DocumentPanelFileTree companyId={companyId} projectId={projectId} selectedArtifactId={activeId} onOpenArtifact={(artifact) => { setOpenTabs((tabs) => (tabs.some((tab) => tab.id === artifact.id) ? tabs : [...tabs, { kind: "artifact", id: artifact.id, title: artifact.title, artifact }])); setActiveId(artifact.id); }} />
          </section> : null}
        <section aria-label="Edit pane" data-testid="document-panel-edit" className="min-h-0 min-w-0 flex-1 overflow-auto p-3 text-sm text-muted-foreground">
          {openTabs.length > 0 ? <DocumentPanelTabs tabs={openTabs} activeId={activeId} unsavedIds={unsavedIds} onSelect={setActiveId} onClose={closeTab} /> : "Edit pane"}
          {openTabs.map((tab) => (
            <div key={tab.id} hidden={tab.id !== activeId} className="mt-3 text-foreground">
              {tab.kind === "artifact" ? <DocumentPanelEditor artifact={tab.artifact} companyId={companyId} subject={tab.artifact.issue.id === issue?.id ? subject : undefined} onDirtyChange={onDirtyChange} /> : (
                <DocumentPanelNewDocument tabId={tab.id} issueId={issue?.id ?? ""} subject={subject} mentions={mentions} imageUploadHandler={imageUploadHandler} onDirtyChange={onDirtyChange} onCancel={() => closeTab(tab.id)} onCreated={(saved) => handleNewDocumentCreated(tab.id, saved)} />
              )}
            </div>
          ))}
        </section>
      </div>
    </ResizablePropertiesPanel>
  );
  const slot = typeof document === "undefined" ? null : document.getElementById(DOCUMENT_PANEL_SLOT_ID);
  return slot ? createPortal(panel, slot) : panel;
}
