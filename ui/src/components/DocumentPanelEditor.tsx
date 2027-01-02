import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { IssueDocument } from "@paperclipai/shared";
import type { CompanyArtifact } from "../api/artifacts";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { MarkdownEditor, type MentionOption } from "./MarkdownEditor";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DocumentPanelOfficeEditor, UnsupportedFile, panelEditorKind } from "./DocumentPanelOfficeEditor";

export interface DocumentPanelEditorProps {
  artifact: CompanyArtifact;
  /** Needed for Word and Excel files, which are edited through the company-scoped WOPI editor. */
  companyId?: string | null;
  /** Document API of the page; defaults to the task documents API. */
  subject?: DocumentPanelSubject | null;
  /** Called whenever the unsaved state of this document changes. */
  onDirtyChange: (id: string, dirty: boolean) => void;
}

export type DocumentPanelSubject = {
  documentsQueryKey: readonly unknown[]; documentRevisionsQueryKey: (key: string) => readonly unknown[];
  listDocuments: () => Promise<IssueDocument[]>; getDocument: (key: string) => Promise<IssueDocument>;
  upsertDocument: (key: string, data: { title: string | null; format: "markdown"; body: string; baseRevisionId: string | null }) => Promise<IssueDocument>;
};
function panelSubject(subject: DocumentPanelSubject | null | undefined, issueId: string): DocumentPanelSubject {
  return subject ?? { documentsQueryKey: queryKeys.issues.documents(issueId), documentRevisionsQueryKey: (key) => queryKeys.issues.documentRevisions(issueId, key), listDocuments: () => issuesApi.listDocuments(issueId), getDocument: (key) => issuesApi.getDocument(issueId, key), upsertDocument: (key, data) => issuesApi.upsertDocument(issueId, key, data) };
}

/** The task document an artifact stands for, or null when it is not a document. */
export function artifactDocumentId(artifact: CompanyArtifact): string | null {
  return artifact.id.startsWith("document:") ? artifact.id.slice("document:".length) : null;
}

/** Edit pane editor: the file type decides the editor (Markdown, WOPI for Word and Excel, or a message and download link). */
export function DocumentPanelEditor({ artifact, companyId, subject, onDirtyChange }: DocumentPanelEditorProps) {
  const kind = panelEditorKind(artifact);
  if (kind === "office") {
    return <DocumentPanelOfficeEditor artifact={artifact} companyId={companyId} onDirtyChange={onDirtyChange} />;
  }
  if (kind === "unsupported") return <UnsupportedFile artifact={artifact} />;
  return <MarkdownPanelEditor artifact={artifact} subject={subject} onDirtyChange={onDirtyChange} />;
}

/** Editor for a Markdown task document: same MarkdownEditor and upsert (revisions) as the task page. */
function MarkdownPanelEditor({ artifact, subject, onDirtyChange }: Pick<DocumentPanelEditorProps, "artifact" | "subject" | "onDirtyChange">) {
  const queryClient = useQueryClient();
  const documentId = artifactDocumentId(artifact);
  const api = panelSubject(subject, artifact.issue.id);
  const listQuery = useQuery({
    queryKey: api.documentsQueryKey,
    queryFn: api.listDocuments,
    enabled: documentId !== null,
  });
  const summary = listQuery.data?.find((doc) => doc.id === documentId) ?? null;
  const docKey = [...api.documentsQueryKey, "panel", summary?.key ?? ""];
  const docQuery = useQuery({
    queryKey: docKey,
    queryFn: () => api.getDocument(summary!.key),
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
      api.upsertDocument(doc!.key, {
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
      void queryClient.invalidateQueries({ queryKey: api.documentsQueryKey });
      void queryClient.invalidateQueries({ queryKey: api.documentRevisionsQueryKey(saved.key) });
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

export interface SavedPanelDocument { id: string; key: string; title: string | null; updatedAt?: Date | string }
export interface DocumentPanelNewDocumentProps {
  tabId: string; issueId: string; subject?: DocumentPanelSubject | null; mentions?: MentionOption[]; imageUploadHandler?: (file: File) => Promise<string>;
  onDirtyChange: (id: string, dirty: boolean) => void; onCancel: () => void; onCreated: (document: SavedPanelDocument) => void;
}
const NEW_DOCUMENT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** New document tab: the key, optional title and Markdown body the task page asks for. */
export function DocumentPanelNewDocument({ tabId, issueId, subject, mentions, imageUploadHandler, onDirtyChange, onCancel, onCreated }: DocumentPanelNewDocumentProps) {
  const queryClient = useQueryClient();
  const api = panelSubject(subject, issueId);
  const [key, setKey] = useState(""); const [title, setTitle] = useState(""); const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const isPlan = key.trim().toLowerCase() === "plan";
  const keyError = key.trim().length > 0 && !NEW_DOCUMENT_KEY_PATTERN.test(key.trim()) ? "Use lowercase letters, numbers, -, or _, and start with a letter or number." : null;
  const dirty = key.trim().length > 0 || title.trim().length > 0 || body.trim().length > 0;

  useEffect(() => { onDirtyChange(tabId, dirty); }, [tabId, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(tabId, false), [tabId, onDirtyChange]);

  // The typed text is snapshotted when create starts, so what is sent is exactly what was on screen.
  const save = useMutation({
    mutationFn: async (input: { key: string; title: string; body: string }) => {
      const normalizedKey = input.key.trim().toLowerCase();
      if (!normalizedKey || !input.body.trim()) throw new Error("Document key and body are required");
      if (!NEW_DOCUMENT_KEY_PATTERN.test(normalizedKey)) throw new Error("Document key must start with a letter or number and use only lowercase letters, numbers, -, or _.");
      const data = { title: normalizedKey === "plan" ? null : input.title.trim() || null, format: "markdown" as const, body: input.body, baseRevisionId: null };
      return api.upsertDocument(normalizedKey, data);
    },
    onSuccess: (saved) => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: api.documentsQueryKey });
      onCreated(saved);
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Could not save the document."),
  });
  const saving = save.isPending;
  function startCreate() {
    if (saving) return;
    save.mutate({ key, title, body });
  }

  return (
    <div className="flex flex-col gap-2">
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
      <Input autoFocus disabled={saving} value={key} onChange={(event) => { if (!saving) setKey(event.target.value.toLowerCase()); }} placeholder="Document key" />
      {keyError ? <p className="text-xs text-destructive">{keyError}</p> : null}
      {!isPlan ? <Input disabled={saving} value={title} onChange={(event) => { if (!saving) setTitle(event.target.value); }} placeholder="Optional title" /> : null}
      <MarkdownEditor value={body} readOnly={saving} onChange={(value) => { if (!saving) setBody(value); }} placeholder="Markdown body" bordered={false} className="bg-transparent" contentClassName="min-h-(--sz-220px) text-sm leading-7" mentions={mentions} imageUploadHandler={imageUploadHandler} onSubmit={startCreate} />
      <div className="flex items-center justify-end gap-2">
        <Button variant="outline" size="sm" disabled={saving} onClick={() => { if (!saving) onCancel(); }}>Cancel</Button>
        <Button size="sm" disabled={saving} onClick={startCreate}>{saving ? "Saving..." : "Create document"}</Button>
      </div>
    </div>
  );
}
