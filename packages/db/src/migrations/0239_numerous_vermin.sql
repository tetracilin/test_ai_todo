CREATE TABLE "ai_account_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"secret_id" uuid,
	"managed_home_key" text,
	"provider_key" text NOT NULL,
	"auth_type" text NOT NULL,
	"base_url" text,
	"state" text NOT NULL,
	"reason_code" text,
	"checked_version" integer,
	"last_checked_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_account_states_auth_type_check" CHECK ("ai_account_states"."auth_type" in ('cli_login', 'api_key', 'custom_endpoint')),
	CONSTRAINT "ai_account_states_state_check" CHECK ("ai_account_states"."state" in ('works', 'login_refused', 'limit_reached', 'not_reachable')),
	CONSTRAINT "ai_account_states_subject_check" CHECK (("ai_account_states"."secret_id" is null) <> ("ai_account_states"."managed_home_key" is null))
);
--> statement-breakpoint
ALTER TABLE "ai_account_states" ADD CONSTRAINT "ai_account_states_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_account_states" ADD CONSTRAINT "ai_account_states_secret_id_company_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_account_states_company_idx" ON "ai_account_states" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_account_states_secret_uq" ON "ai_account_states" USING btree ("secret_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_account_states_company_home_uq" ON "ai_account_states" USING btree ("company_id","managed_home_key");