import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { authApi } from "@/api/auth";
import { Button } from "@/components/ui/button";

const MESSAGES: Record<string, string> = {
  INVALID_OTP: "This code is not correct. Use the code from the newest email.",
  OTP_EXPIRED: "This code is too old. Send a new code.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes were entered. Send a new code.",
};

function plainMessage(error: unknown) {
  const known = MESSAGES[(error as { code?: string }).code ?? ""];
  if (known) return known;
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/**
 * Asks for the code that the server sent to the address of a new account. It keeps the
 * password of the form before it, because the server needs both to accept the code.
 */
export function EmailCodeForm(props: {
  email: string;
  password: string;
  inputClassName: string;
  onVerified: () => void;
  onBack: () => void;
}) {
  const { email, password } = props;
  const [code, setCode] = useState("");
  const verify = useMutation({
    mutationFn: () => authApi.verifyEmailCode({ email, password, otp: code.trim() }),
    onSuccess: props.onVerified,
  });
  // Sign-in of an account that waits for its proof sends a new code.
  const resend = useMutation({
    mutationFn: () => authApi.signInEmail({ email, password }),
    onSuccess: ({ needsEmailCode }) => {
      verify.reset();
      setCode("");
      if (!needsEmailCode) props.onVerified();
    },
  });
  const busy = verify.isPending || resend.isPending;
  const error = verify.error ?? resend.error;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && code.trim()) verify.mutate();
  };

  return (
    <form className="mt-6 space-y-4" onSubmit={submit} data-testid="email-code-form">
      <p className="text-sm">
        We sent an email to <strong>{email}</strong>. Enter the 6-digit code from it. The code is valid for 10 minutes.
      </p>
      <div>
        <label htmlFor="email-code" className="text-xs text-muted-foreground mb-1 block">Code from the email</label>
        <input
          id="email-code"
          name="otp"
          className={props.inputClassName}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          inputMode="numeric"
          autoComplete="one-time-code"
          required
          aria-required="true"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "email-code-message" : undefined}
          autoFocus
        />
      </div>
      {error ? (
        <p id="email-code-message" role="alert" className="text-xs text-destructive">{plainMessage(error)}</p>
      ) : resend.isSuccess ? (
        <p role="status" className="text-xs text-muted-foreground">We sent a new code. The old code does not work any more.</p>
      ) : null}
      <Button type="submit" className="w-full" disabled={busy || !code.trim()}>
        {verify.isPending ? "Working…" : "Confirm email address"}
      </Button>
      <div className="flex justify-between">
        <Button type="button" variant="link" size="sm" disabled={busy} onClick={() => { verify.reset(); resend.mutate(); }}>
          Send a new code
        </Button>
        <Button type="button" variant="link" size="sm" disabled={busy} onClick={props.onBack}>Back</Button>
      </div>
    </form>
  );
}
