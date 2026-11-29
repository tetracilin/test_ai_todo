import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { CompanyArtifact } from "../api/artifacts";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { OfficeEditorEmbed, type OfficeEditorSession } from "./OfficeEditorEmbed";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type PanelEditorKind = "markdown" | "office" | "unsupported";

/** The editor a file needs: Markdown documents, Word and Excel files, or none. */
export function panelEditorKind(artifact: CompanyArtifact): PanelEditorKind {
  if (artifact.id.startsWith("document:")) return "markdown";
  return /\.(docx|xlsx)$/i.test(artifact.title) ? "office" : "unsupported";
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

  const listQuery = useQuery({
    queryKey: queryKeys.issues.artifacts(companyId ?? "", issueId),
    queryFn: () => issuesApi.listArtifacts(companyId!, issueId),
    enabled: Boolean(companyId),
  });
  // The WOPI editor works on the versioned file of the task; the pane's file is matched to it by name.
  const entity =
    listQuery.data?.artifacts.find(
      (item) => item.name === artifact.title && (item.format === "docx" || item.format === "xlsx"),
    ) ?? null;

  const open = useMutation({
    mutationFn: () => {
      if (!versionName.trim()) throw new Error("Version name is required for DOCX/XLSX saves.");
      return issuesApi.createArtifactEditorSession(companyId!, entity!.id, versionName.trim());
    },
    onSuccess: (created) => setSession({ actionUrl: created.actionUrl, formParameters: created.formParameters }),
  });

  useEffect(() => {
    onDirtyChange(artifact.id, dirty);
  }, [artifact.id, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(artifact.id, false), [artifact.id, onDirtyChange]);

  const onModifiedChange = useCallback((modified: boolean) => setDirty(modified), []);

  if (!companyId || listQuery.isLoading) return <p>Loading…</p>;
  if (listQuery.error) return <p role="alert">Could not load the file.</p>;
  if (!entity) return <UnsupportedFile artifact={artifact} />;

  return (
    <div className="flex min-h-(--sz-560px) flex-col gap-2">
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
    </div>
  );
}
