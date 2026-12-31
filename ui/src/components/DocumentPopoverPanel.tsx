import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import type { CompanyArtifact } from "../api/artifacts";
import { DocumentPanelFileTree } from "./DocumentPanelFileTree";
import { DocumentPanelTabs } from "./DocumentPanelTabs";
import { DocumentPanelEditor } from "./DocumentPanelEditor";
import { ResizablePropertiesPanel } from "./PropertiesPanel";
import { useOptionalPanel } from "../context/PanelContext";
import { Button } from "@/components/ui/button";

export interface DocumentPopoverPanelProps {
  documentKey: string | null;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  companyId?: string | null;
  projectId?: string | null;
  /** Ids of open files with unsaved changes (set by the editors). Closing them asks for confirmation. */
  unsavedIds?: ReadonlySet<string>;
}

export const DOCUMENT_PANEL_SLOT_ID = "document-panel-slot";
const WIDTH_STORAGE_KEY = "documentPanel.width";
const DEFAULT_PANEL_WIDTH = 480;
const DISCARD_MESSAGE = "This document has unsaved changes. Close it and lose them?";

/**
 * Right-side document workspace: a docked, resizable panel (no modal overlay,
 * no focus trap) so the task stays visible and usable; the file tree collapses.
 */
export function DocumentPopoverPanel({ documentKey, onClose, returnFocusRef, companyId, projectId, unsavedIds: externalUnsavedIds }: DocumentPopoverPanelProps) {
  const open = documentKey !== null;
  const setDocumentPanelOpen = useOptionalPanel()?.setDocumentPanelOpen;
  useEffect(() => {
    if (!open) return;
    setDocumentPanelOpen?.(true);
    return () => setDocumentPanelOpen?.(false);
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
  const [openTabs, setOpenTabs] = useState<CompanyArtifact[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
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
    setOpenTabs([]);
    setActiveId(null);
    onClose();
    returnFocusRef?.current?.focus();
  }
  if (!open) return null;
  const header = (
    <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
      <span className="truncate text-sm font-medium">{documentKey} document</span>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon-xs" className="size-7" title={fileTreeOpen ? "Hide file tree" : "Show file tree"} aria-label={fileTreeOpen ? "Hide file tree" : "Show file tree"} aria-expanded={fileTreeOpen} onClick={() => setFileTreeOpen((open) => !open)}>{fileTreeOpen ? <PanelLeftClose className="h-3.5 w-3.5" /> : <PanelLeftOpen className="h-3.5 w-3.5" />}</Button>
        <Button variant="ghost" size="icon-xs" className="size-7" title="Close document panel" aria-label="Close document panel" onClick={handleClose}><X className="h-4 w-4" /></Button>
      </div>
    </div>
  );
  const panel = (
    <ResizablePropertiesPanel panelVisible setPanelVisible={() => {}} header={header} mobileFullScreen
      ariaLabel={`${documentKey} document panel`} panelTestId="document-popover-panel" storageKey={WIDTH_STORAGE_KEY} defaultWidth={DEFAULT_PANEL_WIDTH}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); handleClose(); } }}>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {fileTreeOpen ? (
          <section aria-label="File tree" data-testid="document-panel-file-tree" className="min-h-0 min-w-0 shrink-0 overflow-auto border-b border-border p-3 text-sm text-muted-foreground md:w-56 md:border-b-0 md:border-r">
            <DocumentPanelFileTree
              companyId={companyId} projectId={projectId} selectedArtifactId={activeId}
              onOpenArtifact={(artifact) => {
                setOpenTabs((tabs) => (tabs.some((tab) => tab.id === artifact.id) ? tabs : [...tabs, artifact]));
                setActiveId(artifact.id);
              }}
            />
          </section>
        ) : null}
        <section aria-label="Edit pane" data-testid="document-panel-edit" className="min-h-0 min-w-0 flex-1 overflow-auto p-3 text-sm text-muted-foreground">
          {openTabs.length > 0 ? (
            <DocumentPanelTabs tabs={openTabs} activeId={activeId} unsavedIds={unsavedIds} onSelect={setActiveId} onClose={closeTab} />
          ) : "Edit pane"}
          {/* Every open tab keeps its editor mounted, so switching tabs keeps drafts and unsaved marks. */}
          {openTabs.map((tab) => (
            <div key={tab.id} hidden={tab.id !== activeId} className="mt-3 text-foreground">
              <DocumentPanelEditor artifact={tab} companyId={companyId} onDirtyChange={onDirtyChange} />
            </div>
          ))}
        </section>
      </div>
    </ResizablePropertiesPanel>
  );
  const slot = typeof document === "undefined" ? null : document.getElementById(DOCUMENT_PANEL_SLOT_ID);
  return slot ? createPortal(panel, slot) : panel;
}
