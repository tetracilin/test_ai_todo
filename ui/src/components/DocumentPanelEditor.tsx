import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompanyArtifact } from "../api/artifacts";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { MarkdownEditor } from "./MarkdownEditor";
import { Button } from "@/components/ui/button";
import { DocumentPanelOfficeEditor, UnsupportedFile, panelEditorKind } from "./DocumentPanelOfficeEditor";

export interface DocumentPanelEditorProps {
  artifact: CompanyArtifact;
  /** Needed for Word and Excel files, which are edited through the company-scoped WOPI editor. */
  companyId?: string | null;
  /** Called whenever the unsaved state of this document changes. */
  onDirtyChange: (id: string, dirty: boolean) => void;
}

/** The task document an artifact stands for, or null when it is not a document. */
export function artifactDocumentId(artifact: CompanyArtifact): string | null {
  return artifact.id.startsWith("document:") ? artifact.id.slice("document:".length) : null;
}

/** Edit pane editor: the file type decides the editor (Markdown, WOPI for Word and Excel, or a message and download link). */
export function DocumentPanelEditor({ artifact, companyId, onDirtyChange }: DocumentPanelEditorProps) {
  const kind = panelEditorKind(artifact);
  if (kind === "office") {
    return <DocumentPanelOfficeEditor artifact={artifact} companyId={companyId} onDirtyChange={onDirtyChange} />;
  }
  if (kind === "unsupported") return <UnsupportedFile artifact={artifact} />;
  return <MarkdownPanelEditor artifact={artifact} onDirtyChange={onDirtyChange} />;
}

/** Editor for a Markdown task document: same MarkdownEditor and upsert (revisions) as the task page. */
function MarkdownPanelEditor({ artifact, onDirtyChange }: Pick<DocumentPanelEditorProps, "artifact" | "onDirtyChange">) {
  const queryClient = useQueryClient();
  const documentId = artifactDocumentId(artifact);
  const issueId = artifact.issue.id;
  const listQuery = useQuery({
    queryKey: queryKeys.issues.documents(issueId),
    queryFn: () => issuesApi.listDocuments(issueId),
    enabled: documentId !== null,
  });
  const summary = listQuery.data?.find((doc) => doc.id === documentId) ?? null;
  const docKey = [...queryKeys.issues.documents(issueId), "panel", summary?.key ?? ""];
  const docQuery = useQuery({
    queryKey: docKey,
    queryFn: () => issuesApi.getDocument(issueId, summary!.key),
    enabled: summary !== null && summary.format === "markdown",
  });
  const doc = docQuery.data ?? null;
  // The draft remembers the revision it started from, so a later refetch cannot hide another writer's save.
  const [draftState, setDraftState] = useState<{ body: string; baseRevisionId: string | null } | null>(null);
  const draft = draftState?.body ?? null;
  const [error, setError] = useState<string | null>(null);
  const dirty = doc !== null && draft !== null && draft !== doc.body;

  useEffect(() => {
    onDirtyChange(artifact.id, dirty);
  }, [artifact.id, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(artifact.id, false), [artifact.id, onDirtyChange]);

  const save = useMutation({
    mutationFn: (input: { body: string; baseRevisionId: string | null }) =>
      issuesApi.upsertDocument(issueId, doc!.key, {
        title: doc!.title ?? null,
        format: "markdown",
        body: input.body,
        baseRevisionId: input.baseRevisionId,
      }),
    onSuccess: (saved, input) => {
      setError(null);
      // Keep text typed while the save was running; it now builds on the saved revision.
      setDraftState((current) =>
        current && current.body !== input.body ? { ...current, baseRevisionId: saved.latestRevisionId } : null,
      );
      queryClient.setQueryData(docKey, saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documentRevisions(issueId, saved.key) });
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Could not save the document."),
  });

  function startSave() {
    if (draftState) save.mutate(draftState);
  }

  if (listQuery.isLoading || docQuery.isLoading) return <p>Loading…</p>;
  if (listQuery.error || docQuery.error) return <p role="alert">Could not load the document.</p>;
  if (!summary || summary.format !== "markdown" || !doc) return <p>Only Markdown documents can be edited here.</p>;

  return (
    <div className="flex flex-col gap-2">
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <MarkdownEditor
        value={draft ?? doc.body}
        onChange={(body) =>
          setDraftState((current) => ({ body, baseRevisionId: current ? current.baseRevisionId : doc.latestRevisionId }))
        }
        placeholder="Markdown body"
        onSubmit={() => {
          if (dirty && !save.isPending) startSave();
        }}
      />
      <div>
        <Button size="sm" disabled={!dirty || save.isPending} onClick={startSave}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}
