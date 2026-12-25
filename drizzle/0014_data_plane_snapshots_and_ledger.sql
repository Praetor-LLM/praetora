CREATE TABLE "ai_idempotency_keys" (
	"product_tenant_id" text NOT NULL,
	"customer_key" text NOT NULL,
	"resource_key" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_idempotency_keys_pk" PRIMARY KEY("product_tenant_id","customer_key","resource_key","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "policy_snapshot_dirty" (
	"product_tenant_id" text PRIMARY KEY NOT NULL,
	"marked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "policy_snapshots" (
	"kind" text NOT NULL,
	"snapshot_key" text NOT NULL,
	"product_tenant_id" text NOT NULL,
	"snapshot_version" integer NOT NULL,
	"catalog_version" text NOT NULL,
	"document" jsonb NOT NULL,
	"stale" boolean DEFAULT false NOT NULL,
	"compiled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_snapshots_pk" PRIMARY KEY("kind","snapshot_key"),
	CONSTRAINT "policy_snapshots_kind_check" CHECK ("policy_snapshots"."kind" in ('api_key', 'scope'))
);
--> statement-breakpoint
CREATE TABLE "usage_counters" (
	"product_tenant_id" text NOT NULL,
	"customer_key" text NOT NULL,
	"window" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"requests" bigint DEFAULT 0 NOT NULL,
	"tokens" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_counters_pk" PRIMARY KEY("product_tenant_id","customer_key","window","window_start"),
	CONSTRAINT "usage_counters_window_check" CHECK ("usage_counters"."window" in ('day', 'month'))
);
--> statement-breakpoint
ALTER TABLE "ai_attempts" ADD COLUMN "record_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD COLUMN "record_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD COLUMN "rejected_credential_id" text;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD COLUMN "rejected_credential_owner_customer_id" text;--> statement-breakpoint
ALTER TABLE "ai_idempotency_keys" ADD CONSTRAINT "ai_idempotency_keys_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_snapshots" ADD CONSTRAINT "policy_snapshots_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_counters" ADD CONSTRAINT "usage_counters_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "policy_snapshots_product_idx" ON "policy_snapshots" USING btree ("product_tenant_id");