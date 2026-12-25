CREATE TABLE "retrieval_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"document_id" text NOT NULL,
	"version" text NOT NULL,
	"content_hash" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"text" text NOT NULL,
	"embedding" vector NOT NULL,
	"embedding_model" text NOT NULL,
	"chunker_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retrieval_chunks_resource_scope_complete" CHECK (("retrieval_chunks"."resource_type" is null) = ("retrieval_chunks"."resource_id" is null)),
	CONSTRAINT "retrieval_chunks_offsets_check" CHECK ("retrieval_chunks"."start_offset" >= 0 and "retrieval_chunks"."end_offset" > "retrieval_chunks"."start_offset")
);
--> statement-breakpoint
CREATE TABLE "retrieval_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"document_id" text NOT NULL,
	"version" text NOT NULL,
	"content_hash" text NOT NULL,
	"status" text NOT NULL,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"content_chars" integer NOT NULL,
	"embedding_model" text,
	"chunker_version" text NOT NULL,
	"error_code" text,
	"job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retrieval_documents_resource_scope_complete" CHECK (("retrieval_documents"."resource_type" is null) = ("retrieval_documents"."resource_id" is null)),
	CONSTRAINT "retrieval_documents_status_check" CHECK ("retrieval_documents"."status" in ('processing', 'ready', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "retrieval_chunks" ADD CONSTRAINT "retrieval_chunks_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retrieval_documents" ADD CONSTRAINT "retrieval_documents_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "retrieval_chunks_scope_model_idx" ON "retrieval_chunks" USING btree ("product_tenant_id","customer_tenant_id","resource_type","resource_id","embedding_model");--> statement-breakpoint
CREATE INDEX "retrieval_chunks_document_idx" ON "retrieval_chunks" USING btree ("product_tenant_id","customer_tenant_id","document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "retrieval_documents_owner_document_uq" ON "retrieval_documents" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''),coalesce("resource_type", ''),coalesce("resource_id", ''),"document_id");