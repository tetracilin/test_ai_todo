CREATE TABLE "issue_evidence_requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"min_count" integer DEFAULT 1 NOT NULL,
	"required" boolean DEFAULT true NOT NULL,
	"phase" text DEFAULT 'before_done' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"template_key" text,
	"template_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_evidence_requirements_min_count_check" CHECK ("issue_evidence_requirements"."min_count" >= 1),
	CONSTRAINT "issue_evidence_requirements_phase_check" CHECK ("issue_evidence_requirements"."phase" in ('before_start', 'before_done'))
);
--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD COLUMN "requirement_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_evidence_links" ADD COLUMN "requirement_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_evidence_requirements" ADD CONSTRAINT "issue_evidence_requirements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_evidence_requirements" ADD CONSTRAINT "issue_evidence_requirements_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_evidence_requirements_company_issue_idx" ON "issue_evidence_requirements" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_evidence_requirements_issue_key_uq" ON "issue_evidence_requirements" USING btree ("issue_id","key");--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD CONSTRAINT "issue_attachments_requirement_id_issue_evidence_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."issue_evidence_requirements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_evidence_links" ADD CONSTRAINT "issue_evidence_links_requirement_id_issue_evidence_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."issue_evidence_requirements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_attachments_requirement_idx" ON "issue_attachments" USING btree ("requirement_id");--> statement-breakpoint
CREATE INDEX "issue_evidence_links_requirement_idx" ON "issue_evidence_links" USING btree ("requirement_id");