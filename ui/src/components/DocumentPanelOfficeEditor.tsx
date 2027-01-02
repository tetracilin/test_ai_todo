import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { CompanyArtifact } from "../api/artifacts";
import { healthApi } from "../api/health";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { OfficeEditorEmbed, type OfficeEditorSession } from "./OfficeEditorEmbed";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type PanelEditorKind = "markdown" | "office" | "unsupported";

/** File names the Office editor can open: Word and Excel files. */
export function isOfficeEditableTitle(title: string): boolean {
  return /\.(docx|xlsx)$/i.test(title);
}

/** The editor a file needs: Markdown documents, Word and Excel files, or none. */
export function panelEditorKind(artifact: CompanyArtifact): PanelEditorKind {
  if (artifact.id.startsWith("document:")) return "markdown";
  return isOfficeEditableTitle(artifact.title) ? "office" : "unsupported";
}

/** Message and download link for a file the edit pane cannot edit. */
export function UnsupportedFile({ artifact }: { artifact: CompanyArtifact }) {
  const href = artifact.downloadPath ?? artifact.contentPath;
  return (
    <div className="flex flex-col gap-2">
      <p>{artifact.title} cannot be edited here. Only Markdown, Word and Excel files can be edited.</p>
      {href ? (
        <div>
          <Button asChild variant="outline" size="sm">
            <a href={href} download={artifact.title}>
              Download file
            </a>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Note shown in place of the Word and Excel editor controls when the server has it turned off. */
export const OFFICE_EDITOR_DISABLED_NOTE =
  "Editing Word and Excel files in the browser is not turned on on this server.";

/** Whether this server has the Word and Excel editor turned on. Undefined until health loads, so the button shows as today. */
export function useOfficeEditorEnabled(): boolean | undefined {
  const { data } = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    retry: false,
  });
  return data ? data.features?.officeEditorEnabled === true : undefined;
}

/** Versioned artifact id made from each pane file the first time it is opened, so reopening does not import it again. */
const importedVersionedIds = new Map<string, string>();

export interface DocumentPanelOfficeEditorProps {
  artifact: CompanyArtifact;
  companyId: string | null | undefined;
  onDirtyChange: (id: string, dirty: boolean) => void;
}

/** Edit pane editor for a Word or Excel file: the WOPI editor, which saves a named version of the same file type. */
export function DocumentPanelOfficeEditor({ artifact, companyId, onDirtyChange }: DocumentPanelOfficeEditorProps) {
  const issueId = artifact.issue.id;
  const [versionName, setVersionName] = useState("");
  const [session, setSession] = useState<OfficeEditorSession | null>(null);
  const [dirty, setDirty] = useState(false);
  const officeEditorEnabled = useOfficeEditorEnabled();

  const open = useMutation({
    mutationFn: async () => {
      if (!versionName.trim()) throw new Error("Version name is required for DOCX/XLSX saves.");
      // The WOPI editor works on a versioned file of the task. Tree items have no versioned row,
      // so the file's own content is imported once and the returned id is kept for this file.
      let versionedId = importedVersionedIds.get(artifact.id);
      if (!versionedId) {
        // After a page reload the in-memory link is gone: reuse the versioned file already made for this
        // file name in the task, so saved edits show and no duplicate is created.
        const { artifacts } = await issuesApi.listArtifacts(companyId!, issueId);
        const matches = artifacts.filter((row) => row.name === artifact.title);
        if (matches.length > 1) {
          throw new Error(`Several versioned files in this task are named ${artifact.title}. Open the one you want from the artifact manager.`);
        }
        if (matches.length === 1) {
          versionedId = matches[0].id;
          importedVersionedIds.set(artifact.id, versionedId);
        }
      }
      if (!versionedId) {
        const href = artifact.contentPath ?? artifact.downloadPath;
        if (!href) throw new Error("This file has no content to open.");
        const response = await fetch(href, { credentials: "include" });
        if (!response.ok) throw new Error("Could not read the file.");
        const blob = await response.blob();
        const imported = await issuesApi.uploadArtifact(
          companyId!,
          issueId,
          new File([blob], artifact.title, { type: blob.type || artifact.contentType || "application/octet-stream" }),
          versionName.trim(),
        );
        versionedId = imported.id;
        importedVersionedIds.set(artifact.id, versionedId);
      }
      return issuesApi.createArtifactEditorSession(companyId!, versionedId, versionName.trim());
    },
    onSuccess: (created) => setSession({ actionUrl: created.actionUrl, formParameters: created.formParameters }),
  });

  useEffect(() => {
    onDirtyChange(artifact.id, dirty);
  }, [artifact.id, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(artifact.id, false), [artifact.id, onDirtyChange]);

  const onModifiedChange = useCallback((modified: boolean) => setDirty(modified), []);

  if (!companyId) return <p>Loading…</p>;

  return (
    <div className="flex min-h-(--sz-560px) flex-col gap-2">
      <p className="font-medium">{artifact.title}</p>
      {officeEditorEnabled === false ? (
        <p className="text-sm text-muted-foreground">{OFFICE_EDITOR_DISABLED_NOTE}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Version name for OpenOffice save"
              className="min-w-(--sz-220px) flex-1"
              value={versionName}
              onChange={(event) => setVersionName(event.target.value)}
              placeholder="Required version name"
            />
            <Button size="sm" disabled={!versionName.trim() || open.isPending} onClick={() => open.mutate()}>
              {open.isPending ? "Opening editor…" : session ? "Reopen editor" : "Edit with OpenOffice"}
            </Button>
          </div>
          {open.error ? (
            <p role="alert" className="text-destructive">
              {open.error instanceof Error ? open.error.message : "Could not open the editor."}
            </p>
          ) : null}
          {session ? (
            <OfficeEditorEmbed
              session={session}
              artifactName={artifact.title}
              onModifiedChange={onModifiedChange}
              frameTestId="document-panel-office-frame"
            />
          ) : (
            <p>Enter a version name and select Edit with OpenOffice to start a secure browser editor session.</p>
          )}
        </>
      )}
    </div>
  );
}
