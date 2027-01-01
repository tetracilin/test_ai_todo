CREATE TABLE "watchdog_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"watchdog_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"watched_leaf_issue_id" uuid,
	"action" text,
	"confidence" real,
	"reason" text,
	"source" text,
	"judge_kind" text,
	"judge_meta" jsonb,
	"error" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"marked_by_user_id" text,
	"marked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watchdog_suggestions_action_check" CHECK ("watchdog_suggestions"."action" is null or "watchdog_suggestions"."action" in ('decide', 'commit_wip', 'correct_worker', 'close', 'force_close_partial')),
	CONSTRAINT "watchdog_suggestions_confidence_check" CHECK ("watchdog_suggestions"."confidence" is null or ("watchdog_suggestions"."confidence" >= 0 and "watchdog_suggestions"."confidence" <= 1)),
	CONSTRAINT "watchdog_suggestions_status_check" CHECK ("watchdog_suggestions"."status" in ('pending', 'accepted', 'rejected', 'judge_failed'))
);
--> statement-breakpoint
ALTER TABLE "issue_watchdogs" ADD COLUMN "mode" text DEFAULT 'act' NOT NULL;--> statement-breakpoint
ALTER TABLE "watchdog_suggestions" ADD CONSTRAINT "watchdog_suggestions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watchdog_suggestions" ADD CONSTRAINT "watchdog_suggestions_watchdog_id_issue_watchdogs_id_fk" FOREIGN KEY ("watchdog_id") REFERENCES "public"."issue_watchdogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watchdog_suggestions" ADD CONSTRAINT "watchdog_suggestions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watchdog_suggestions" ADD CONSTRAINT "watchdog_suggestions_watched_leaf_issue_id_issues_id_fk" FOREIGN KEY ("watched_leaf_issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "watchdog_suggestions_company_status_idx" ON "watchdog_suggestions" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX "watchdog_suggestions_watchdog_idx" ON "watchdog_suggestions" USING btree ("watchdog_id");--> statement-breakpoint
ALTER TABLE "issue_watchdogs" ADD CONSTRAINT "issue_watchdogs_mode_check" CHECK ("issue_watchdogs"."mode" in ('act', 'suggest'));