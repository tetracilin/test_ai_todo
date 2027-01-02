import { useEffect, useId, useState } from "react";
import type { MissingEvidenceRequirement } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

export type EvidenceRefusalStatus = "done" | "in_progress";

const TITLES: Record<EvidenceRefusalStatus, string> = {
  done: "Chưa đóng được Issue",
  in_progress: "Chưa bắt đầu được Issue",
};

export function IssueEvidenceRefusalDialog(props: {
  open: boolean;
  status: EvidenceRefusalStatus;
  missing: MissingEvidenceRequirement[];
  canOverride: boolean;
  pending?: boolean;
  error?: string | null;
  onClose: () => void;
  onOverride: (reason: string) => void;
}) {
  const { open, status, missing, canOverride, pending = false, error = null, onClose, onOverride } = props;
  const [reason, setReason] = useState("");
  const reasonInputId = useId();
  useEffect(() => {
    if (!open) setReason("");
  }, [open]);
  const trimmedReason = reason.trim();
  const reasonIsValid = trimmedReason.length >= 10 && trimmedReason.length <= 1000;
  const showOverride = status === "done" && canOverride;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{TITLES[status]}</DialogTitle>
        </DialogHeader>
        <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
          {missing.map((item) => (
            <li key={item.key}>{`${item.label}: có ${item.have}, cần ${item.need}`}</li>
          ))}
        </ul>
        {showOverride ? (
          <div className="space-y-2">
            <label className="text-xs text-muted-foreground" htmlFor={reasonInputId}>
              Lý do đóng khi thiếu bằng chứng
            </label>
            <Textarea
              id={reasonInputId}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              disabled={pending}
            />
            {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
            Đóng
          </Button>
          {showOverride ? (
            <Button type="button" onClick={() => onOverride(trimmedReason)} disabled={!reasonIsValid || pending}>
              Vẫn đóng
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
