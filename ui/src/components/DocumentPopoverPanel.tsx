import { useCallback, useMemo, useState, type RefObject } from "react";
import type { CompanyArtifact } from "../api/artifacts";
import { DocumentPanelFileTree } from "./DocumentPanelFileTree";
import { DocumentPanelChat } from "./DocumentPanelChat";
import { DocumentPanelTabs } from "./DocumentPanelTabs";
import { DocumentPanelEditor } from "./DocumentPanelEditor";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

export interface DocumentPopoverPanelProps {
  documentKey: string | null;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  companyId?: string | null;
  projectId?: string | null;
  issueId?: string | null;
  /** Ids of open files with unsaved changes (set by the editors). Closing them asks for confirmation. */
  unsavedIds?: ReadonlySet<string>;
}

const DISCARD_MESSAGE = "This document has unsaved changes. Close it and lose them?";

/**
 * Pop-over shell for a document: file tree and task chat share the left 25%,
 * the edit pane takes the right 75%. Areas hold placeholders until they are built.
 * Radix Dialog supplies the focus trap, Escape handling and focus return.
 */
export function DocumentPopoverPanel({ documentKey, onClose, returnFocusRef, companyId, projectId, issueId, unsavedIds: externalUnsavedIds }: DocumentPopoverPanelProps) {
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
  return (
    <Dialog
      open={documentKey !== null}
      onOpenChange={(open) => {
        if (!open) {
          if (openTabs.some((tab) => unsavedIds?.has(tab.id)) && !window.confirm(DISCARD_MESSAGE)) return;
          setOpenTabs([]);
          setActiveId(null);
          onClose();
        }
      }}
    >
      <DialogContent
        data-testid="document-popover-panel"
        onCloseAutoFocus={(event) => {
          // No Dialog.Trigger is used, so Radix has nothing to refocus: return it to the opening row.
          event.preventDefault();
          returnFocusRef?.current?.focus();
        }}
        className="!max-w-(--pct-90) flex h-(--sz-85vh) w-full flex-col gap-0 overflow-hidden p-0"
      >
        <div className="border-b border-border px-4 py-3">
          <DialogTitle className="truncate text-sm">{documentKey ?? ""} document</DialogTitle>
          <DialogDescription className="sr-only">
            File tree, task chat and edit pane for the {documentKey ?? ""} document.
          </DialogDescription>
        </div>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div className="flex min-h-0 min-w-0 flex-col md:basis-1/4 md:flex-row">
            <section
              aria-label="File tree"
              data-testid="document-panel-file-tree"
              className="min-w-0 flex-1 overflow-auto border-b border-border p-3 text-sm text-muted-foreground md:border-b-0"
            >
              <DocumentPanelFileTree
                companyId={companyId}
                projectId={projectId}
                selectedArtifactId={activeId}
                onOpenArtifact={(artifact) => {
                  setOpenTabs((tabs) => (tabs.some((tab) => tab.id === artifact.id) ? tabs : [...tabs, artifact]));
                  setActiveId(artifact.id);
                }}
              />
            </section>
            <section
              aria-label="Task chat"
              data-testid="document-panel-chat"
              className="min-w-0 flex-1 overflow-auto border-b border-border p-3 text-sm text-muted-foreground md:border-b-0 md:border-l"
            >
              <DocumentPanelChat issueId={issueId} companyId={companyId} projectId={projectId} />
            </section>
          </div>
          <section
            aria-label="Edit pane"
            data-testid="document-panel-edit"
            className="min-h-0 min-w-0 flex-1 overflow-auto p-3 text-sm text-muted-foreground md:basis-3/4 md:border-l md:border-border"
          >
            {openTabs.length > 0 ? (
              <DocumentPanelTabs
                tabs={openTabs}
                activeId={activeId}
                unsavedIds={unsavedIds}
                onSelect={setActiveId}
                onClose={closeTab}
              />
            ) : (
              "Edit pane"
            )}
            {/* Every open tab keeps its editor mounted, so switching tabs keeps drafts and unsaved marks. */}
            {openTabs.map((tab) => (
              <div key={tab.id} hidden={tab.id !== activeId} className="mt-3 text-foreground">
                <DocumentPanelEditor artifact={tab} companyId={companyId} onDirtyChange={onDirtyChange} />
              </div>
            ))}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
