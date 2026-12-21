CREATE TABLE "users" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"password_hash" text,
	"lat" double precision,
	"lng" double precision,
	"is_eval" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "riders" (
	"user_id" varchar(64) PRIMARY KEY NOT NULL,
	"capacity" integer NOT NULL,
	"active_count" integer NOT NULL,
	"reserved_count" integer NOT NULL,
	CONSTRAINT "riders_capacity_check" CHECK ("riders"."active_count" >= 0 AND "riders"."reserved_count" >= 0 AND "riders"."active_count" + "riders"."reserved_count" <= "riders"."capacity")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"customer_id" varchar(64) NOT NULL,
	"restaurant_id" varchar(64) NOT NULL,
	"rider_id" varchar(64),
	"status" text NOT NULL,
	"payment_status" text NOT NULL,
	"items" jsonb NOT NULL,
	"total" numeric(12, 2) NOT NULL,
	"pickup_lat" double precision NOT NULL,
	"pickup_lng" double precision NOT NULL,
	"dropoff_lat" double precision NOT NULL,
	"dropoff_lng" double precision NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"batch_id" varchar(64),
	"dispatch_round" integer NOT NULL,
	"surge_ratio" numeric(6, 2),
	"promised_at" timestamp with time zone NOT NULL,
	"cancel_reason" text,
	"cancelled_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"assigned_at" timestamp with time zone,
	"picked_up_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "orders_total_check" CHECK ("orders"."total" >= 0)
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"order_id" varchar(64) NOT NULL,
	"rider_id" varchar(64) NOT NULL,
	"status" text NOT NULL,
	"round" integer NOT NULL,
	"distance_m" integer NOT NULL,
	"batched_with" varchar(64),
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "payment_events" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"order_id" varchar(64),
	"amount" numeric(12, 2),
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" varchar(64) NOT NULL,
	"type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"actor_id" varchar(64),
	"actor_role" text NOT NULL,
	"meta" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "outbox_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"topic" text NOT NULL,
	"payload" jsonb NOT NULL,
	"delay_ms" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "riders" ADD CONSTRAINT "riders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_users_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_rider_id_users_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_rider_id_riders_user_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "orders_idem" ON "orders" USING btree ("customer_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "orders_waiting" ON "orders" USING btree ("ready_at") WHERE "orders"."status" = 'READY' AND "orders"."rider_id" IS NULL;--> statement-breakpoint
CREATE INDEX "orders_rider_active" ON "orders" USING btree ("rider_id") WHERE "orders"."status" IN ('READY', 'PICKED_UP');--> statement-breakpoint
CREATE INDEX "orders_customer" ON "orders" USING btree ("customer_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "offers_one_pending_per_order" ON "offers" USING btree ("order_id") WHERE "offers"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "offers_one_accepted_per_order" ON "offers" USING btree ("order_id") WHERE "offers"."status" = 'ACCEPTED';--> statement-breakpoint
CREATE INDEX "offers_rider_pending" ON "offers" USING btree ("rider_id") WHERE "offers"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "offers_pending_expiry" ON "offers" USING btree ("expires_at") WHERE "offers"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "offers_order_round" ON "offers" USING btree ("order_id","round");--> statement-breakpoint
CREATE INDEX "order_events_order" ON "order_events" USING btree ("order_id","id");