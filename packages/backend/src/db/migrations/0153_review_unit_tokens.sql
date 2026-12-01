ALTER TABLE "pr_code_review_runs" ADD COLUMN IF NOT EXISTS "input_tokens" bigint;
--> statement-breakpoint
ALTER TABLE "pr_code_review_runs" ADD COLUMN IF NOT EXISTS "output_tokens" bigint;
--> statement-breakpoint
ALTER TABLE "pr_code_review_runs" ADD COLUMN IF NOT EXISTS "cache_read_tokens" bigint;
--> statement-breakpoint
ALTER TABLE "pr_code_review_runs" ADD COLUMN IF NOT EXISTS "cache_write_tokens" bigint;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_pr_code_review_runs_workspace_settled"
  ON "pr_code_review_runs" ("workspace_id", "settled_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_loop_runs_workbench" ON "loop_runs" ("workbench_id") WHERE "workbench_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_workflow_runs_workbench" ON "workflow_runs" ("workbench_id") WHERE "workbench_id" IS NOT NULL;
