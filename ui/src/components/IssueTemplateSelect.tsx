import type { IssueTemplate } from "@paperclipai/shared";

/** Pick the evidence template of an Issue; under the select, what the chosen template asks for. */
export function IssueTemplateSelect({
  templates, value, onChange, disabled = false, noneLabel = "Không dùng mẫu", ariaLabel = "Mẫu hồ sơ",
}: {
  templates: IssueTemplate[];
  value: string;
  onChange: (templateKey: string) => void;
  disabled?: boolean;
  noneLabel?: string;
  ariaLabel?: string;
}) {
  const selected = templates.find((template) => template.key === value) ?? null;
  return (
    <div className="space-y-1">
      <select
        aria-label={ariaLabel}
        className="max-w-full rounded-md border border-border bg-transparent px-2 py-1 text-xs outline-none"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{noneLabel}</option>
        {templates.map((template) => <option key={template.key} value={template.key}>{template.title}</option>)}
      </select>
      {selected ? (
        <div className="max-w-md space-y-1">
          <p className="text-(length:--text-micro) text-muted-foreground">{selected.description}</p>
          <ul className="flex flex-wrap gap-1">
            {selected.requirements.map((requirement) => (
              <li key={requirement.key} className="rounded-full border border-border px-1.5 py-0.5 text-(length:--text-nano) text-muted-foreground">
                {requirement.label}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
