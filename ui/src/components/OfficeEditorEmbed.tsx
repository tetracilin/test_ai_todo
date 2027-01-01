import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { authApi } from "../api/auth";

export interface OfficeEditorSession {
  actionUrl: string;
  formParameters: Record<string, string>;
  /** Origin of the embedded editor; falls back to the origin of actionUrl. */
  editorOrigin?: string;
}

export interface OfficeEditorEmbedProps {
  session: OfficeEditorSession;
  artifactName: string;
  /** Called when the editor reports that the document has (or no longer has) unsaved changes. */
  onModifiedChange?: (modified: boolean) => void;
  /** Test id of the iframe. */
  frameTestId?: string;
}

/** A message from the Collabora editor that the page reacts to. */
export type EditorMessage =
  | { kind: "modified"; modified: boolean }
  | { kind: "save"; success: boolean }
  | { kind: "token-expired" }
  | { kind: "loading"; status: string };

function parseEditorPayload(data: unknown): { messageId: string; values: Record<string, unknown> } | null {
  let payload: unknown = data;
  if (typeof data === "string") {
    try {
      payload = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object") return null;
  const { MessageId, Values } = payload as { MessageId?: unknown; Values?: unknown };
  if (typeof MessageId !== "string") return null;
  const values = Values && typeof Values === "object" ? (Values as Record<string, unknown>) : {};
  return { messageId: MessageId, values };
}

/** Reads a Collabora postMessage message from the editor, or null when it is not one we handle. */
export function readEditorMessage(data: unknown): EditorMessage | null {
  const message = parseEditorPayload(data);
  if (!message) return null;
  const { messageId, values } = message;
  if (messageId === "Doc_ModifiedStatus") {
    return typeof values.Modified === "boolean" ? { kind: "modified", modified: values.Modified } : null;
  }
  if (messageId === "Action_Save_Resp") {
    // "unmodified" means nothing was pending, so there is nothing unsaved.
    if (values.result === "unmodified") return { kind: "save", success: true };
    return typeof values.success === "boolean" ? { kind: "save", success: values.success } : null;
  }
  if (messageId === "App_TokenExpired") return { kind: "token-expired" };
  if (messageId === "App_LoadingStatus") {
    return typeof values.Status === "string" ? { kind: "loading", status: values.Status } : null;
  }
  return null;
}

/** Reads the "modified" flag from a WOPI host message such as Collabora's Doc_ModifiedStatus, or null. */
export function readModifiedMessage(data: unknown): boolean | null {
  const message = readEditorMessage(data);
  return message?.kind === "modified" ? message.modified : null;
}

/** The origin of the embedded editor, used as the target origin of our postMessages. */
export function editorOriginOf(session: OfficeEditorSession): string | null {
  for (const candidate of [session.editorOrigin, session.actionUrl]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).origin;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function signInHref(): string {
  if (typeof window === "undefined") return "/auth";
  return `/auth?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
}

type SaveIssue = "failed" | "signed-out";

/** The WOPI editor of a Word or Excel file: a hidden form post into an iframe. Shared by the artifact manager and the edit pane. */
export function OfficeEditorEmbed({ session, artifactName, onModifiedChange, frameTestId = "artifact-editor-frame" }: OfficeEditorEmbedProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const frameName = `artifact-editor-${useId().replaceAll(":", "")}`;
  const editorOrigin = useMemo(() => editorOriginOf(session), [session]);
  const [saveIssue, setSaveIssue] = useState<SaveIssue | null>(null);

  const sendReady = useCallback(() => {
    const target = frameRef.current?.contentWindow;
    if (!target || !editorOrigin) return;
    target.postMessage(
      JSON.stringify({ MessageId: "Host_PostmessageReady", SendTime: Date.now(), Values: {} }),
      editorOrigin,
    );
  }, [editorOrigin]);

  useEffect(() => {
    formRef.current?.requestSubmit();
  }, [session]);

  useEffect(() => {
    setSaveIssue(null);
  }, [session]);

  useEffect(() => {
    let alive = true;
    let latestEvent = 0;
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      if (!editorOrigin || event.origin !== editorOrigin) return;
      const message = readEditorMessage(event.data);
      if (!message) return;
      if (message.kind === "modified") {
        onModifiedChange?.(message.modified);
        return;
      }
      if (message.kind === "loading") {
        if (message.status === "Initialized") sendReady();
        return;
      }
      if (message.kind === "token-expired") {
        latestEvent += 1;
        setSaveIssue("signed-out");
        return;
      }
      const sequence = ++latestEvent;
      if (message.success) {
        setSaveIssue(null);
        return;
      }
      // The access token lasts as long as the login session: a failed save may mean the login ended.
      setSaveIssue("failed");
      void authApi.getSession()
        .then((activeSession) => {
          if (alive && sequence === latestEvent && !activeSession) setSaveIssue("signed-out");
        })
        .catch(() => {});
    };
    window.addEventListener("message", onMessage);
    return () => {
      alive = false;
      window.removeEventListener("message", onMessage);
    };
  }, [editorOrigin, onModifiedChange, sendReady]);

  return (
    <>
      <form ref={formRef} action={session.actionUrl} method="post" target={frameName} className="hidden" aria-hidden="true">
        {Object.entries(session.formParameters).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
        <button type="submit">Open OpenOffice editor</button>
      </form>
      {saveIssue ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {saveIssue === "signed-out" ? (
            <>
              <span>You are no longer signed in, so the last changes are not saved. Your text stays in the editor.</span>
              <a
                className="font-medium underline underline-offset-2"
                href={signInHref()}
                target="_blank"
                rel="noopener noreferrer"
              >
                Sign in
              </a>
            </>
          ) : (
            <span>The last changes are not saved. Save the file again to keep them.</span>
          )}
        </div>
      ) : null}
      <iframe
        ref={frameRef}
        data-testid={frameTestId}
        name={frameName}
        title={`OpenOffice editing area for ${artifactName}`}
        className="min-h-0 flex-1 rounded-md border border-border bg-muted/20"
        onLoad={sendReady}
      />
    </>
  );
}
