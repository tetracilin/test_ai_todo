CREATE TABLE "estimator_experience" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid,
	"user_id" text,
	"level" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "estimator_experience_level_check" CHECK ("estimator_experience"."level" between 1 and 4),
	CONSTRAINT "estimator_experience_subject_check" CHECK (("estimator_experience"."agent_id" is null) <> ("estimator_experience"."user_id" is null))
);
--> statement-breakpoint
CREATE TABLE "estimator_settings" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"provider" text DEFAULT 'history' NOT NULL,
	"minutes_per_man_day" integer DEFAULT 480 NOT NULL,
	"allowed_inputs" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "estimator_settings_minutes_per_man_day_check" CHECK ("estimator_settings"."minutes_per_man_day" > 0)
);
--> statement-breakpoint
CREATE TABLE "issue_effort_actuals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"human_minutes" integer NOT NULL,
	"author_agent_id" uuid,
	"author_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_effort_actuals_minutes_check" CHECK ("issue_effort_actuals"."human_minutes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "issue_estimates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"source" text NOT NULL,
	"provider" text,
	"model" text,
	"status" text DEFAULT 'active' NOT NULL,
	"human_low_minutes" integer,
	"human_likely_minutes" integer,
	"human_high_minutes" integer,
	"agent_low_minutes" integer,
	"agent_high_minutes" integer,
	"confidence" text,
	"reasons" jsonb,
	"inputs_used" jsonb,
	"cost_usd_cents" integer,
	"author_agent_id" uuid,
	"author_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_estimates_source_check" CHECK ("issue_estimates"."source" in ('manual', 'history', 'model')),
	CONSTRAINT "issue_estimates_status_check" CHECK ("issue_estimates"."status" in ('active', 'failed')),
	CONSTRAINT "issue_estimates_human_range_check" CHECK ("issue_estimates"."human_low_minutes" is null or "issue_estimates"."human_high_minutes" is null or ("issue_estimates"."human_low_minutes" > 0 and "issue_estimates"."human_low_minutes" <= "issue_estimates"."human_likely_minutes" and "issue_estimates"."human_likely_minutes" <= "issue_estimates"."human_high_minutes"))
);
--> statement-breakpoint
ALTER TABLE "estimator_experience" ADD CONSTRAINT "estimator_experience_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimator_settings" ADD CONSTRAINT "estimator_settings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_effort_actuals" ADD CONSTRAINT "issue_effort_actuals_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_effort_actuals" ADD CONSTRAINT "issue_effort_actuals_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_estimates" ADD CONSTRAINT "issue_estimates_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_estimates" ADD CONSTRAINT "issue_estimates_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "estimator_experience_company_agent_uq" ON "estimator_experience" USING btree ("company_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "estimator_experience_company_user_uq" ON "estimator_experience" USING btree ("company_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_effort_actuals_issue_uq" ON "issue_effort_actuals" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "issue_effort_actuals_company_idx" ON "issue_effort_actuals" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "issue_estimates_company_issue_created_idx" ON "issue_estimates" USING btree ("company_id","issue_id","created_at");