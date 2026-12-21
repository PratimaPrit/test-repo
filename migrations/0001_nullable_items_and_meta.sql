ALTER TABLE "orders" ALTER COLUMN "items" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "order_events" ALTER COLUMN "meta" DROP NOT NULL;