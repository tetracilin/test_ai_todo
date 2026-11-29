import { useEffect, useId, useRef } from "react";

export interface OfficeEditorSession {
  actionUrl: string;
  formParameters: Record<string, string>;
}

export interface OfficeEditorEmbedProps {
  session: OfficeEditorSession;
  artifactName: string;
  /** Called when the editor reports that the document has (or no longer has) unsaved changes. */
  onModifiedChange?: (modified: boolean) => void;
  /** Test id of the iframe. */
  frameTestId?: string;
}

/** Reads the "modified" flag from a WOPI host message such as Collabora's Doc_ModifiedStatus, or null. */
export function readModifiedMessage(data: unknown): boolean | null {
  let message: unknown = data;
  if (typeof data === "string") {
    try {
      message = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!message || typeof message !== "object") return null;
  const { MessageId, Values } = message as { MessageId?: unknown; Values?: { Modified?: unknown } };
  if (MessageId !== "Doc_ModifiedStatus") return null;
  return typeof Values?.Modified === "boolean" ? Values.Modified : null;
}

/** The WOPI editor of a Word or Excel file: a hidden form post into an iframe. Shared by the artifact manager and the edit pane. */
export function OfficeEditorEmbed({ session, artifactName, onModifiedChange, frameTestId = "artifact-editor-frame" }: OfficeEditorEmbedProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const frameName = `artifact-editor-${useId().replaceAll(":", "")}`;

  useEffect(() => {
    formRef.current?.requestSubmit();
  }, [session]);

  useEffect(() => {
    if (!onModifiedChange) return;
    const onMessage = (event: MessageEvent) => {
      if (frameRef.current && event.source !== frameRef.current.contentWindow) return;
      const modified = readModifiedMessage(event.data);
      if (modified !== null) onModifiedChange(modified);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onModifiedChange]);

  return (
    <>
      <form ref={formRef} action={session.actionUrl} method="post" target={frameName} className="hidden" aria-hidden="true">
        {Object.entries(session.formParameters).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
        <button type="submit">Open OpenOffice editor</button>
      </form>
      <iframe
        ref={frameRef}
        data-testid={frameTestId}
        name={frameName}
        title={`OpenOffice editing area for ${artifactName}`}
        className="min-h-0 flex-1 rounded-md border border-border bg-muted/20"
      />
    </>
  );
}
