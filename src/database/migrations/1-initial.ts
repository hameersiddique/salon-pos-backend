import type { MigrationInterface, QueryRunner } from 'typeorm';

const id = 'id uuid PRIMARY KEY DEFAULT gen_random_uuid()';
const createdAt = 'created_at timestamptz NOT NULL DEFAULT now()';

export class Initial1700000000000 implements MigrationInterface {
  name = 'Initial1700000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
    CREATE TABLE staff (
      ${id}, name text NOT NULL, phone text NOT NULL, email text NOT NULL, address text NOT NULL DEFAULT '',
      photo text NOT NULL DEFAULT '', designation text NOT NULL, joining_date date NOT NULL,
      salary bigint CHECK (salary >= 0),
      status text NOT NULL CHECK (status IN ('active','inactive','suspended','terminated')),
      shift_start text, shift_end text, portal_enabled boolean NOT NULL DEFAULT false, ${createdAt});

    CREATE TABLE users (
      ${id}, name text NOT NULL, email text NOT NULL, password_hash text NOT NULL,
      is_super_admin boolean NOT NULL DEFAULT false, staff_id uuid UNIQUE REFERENCES staff(id),
      failed_attempts int NOT NULL DEFAULT 0, locked_until timestamptz, ${createdAt});
    CREATE UNIQUE INDEX users_email_uq ON users (lower(email));

    CREATE TABLE sessions (
      ${id}, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, family uuid NOT NULL,
      token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, revoked_at timestamptz, revoked_reason text,
      ip text NOT NULL DEFAULT '', user_agent text NOT NULL DEFAULT '', ${createdAt});
    CREATE INDEX sessions_user_idx ON sessions (user_id);
    CREATE INDEX sessions_family_idx ON sessions (family);

    CREATE TABLE roles (${id}, name text NOT NULL, description text NOT NULL DEFAULT '', ${createdAt});
    CREATE UNIQUE INDEX roles_name_uq ON roles (lower(name));
    CREATE TABLE permissions (key text PRIMARY KEY, module text NOT NULL, label text NOT NULL);
    CREATE TABLE role_permissions (
      role_id uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      permission_key text NOT NULL REFERENCES permissions(key), PRIMARY KEY (role_id, permission_key));
    CREATE TABLE staff_roles (
      staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
      role_id uuid NOT NULL REFERENCES roles(id), PRIMARY KEY (staff_id, role_id));
    CREATE TABLE user_permissions (
      staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
      permission_key text NOT NULL REFERENCES permissions(key),
      effect text NOT NULL CHECK (effect IN ('allow','deny')), PRIMARY KEY (staff_id, permission_key));

    CREATE TABLE customers (
      ${id}, name text NOT NULL, phone text NOT NULL UNIQUE CHECK (phone ~ '^\\+[0-9]{8,15}$'),
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','blocked')),
      notes text NOT NULL DEFAULT '', total_visits int NOT NULL DEFAULT 0 CHECK (total_visits >= 0),
      total_spent bigint NOT NULL DEFAULT 0 CHECK (total_spent >= 0), last_visit_at timestamptz, ${createdAt});

    CREATE TABLE services (
      ${id}, name text NOT NULL, description text NOT NULL DEFAULT '', price bigint NOT NULL CHECK (price >= 0),
      duration_min int CHECK (duration_min > 0), active boolean NOT NULL DEFAULT true, deleted_at timestamptz,
      ${createdAt}, updated_at timestamptz NOT NULL DEFAULT now());

    CREATE TABLE deals (
      ${id}, name text NOT NULL, description text NOT NULL DEFAULT '',
      discount_type text NOT NULL CHECK (discount_type IN ('none','fixed','percent','price')),
      discount_value bigint NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
      promo_price bigint CHECK (promo_price >= 0), promo_start date, promo_end date, start_date date, end_date date,
      max_total_uses int CHECK (max_total_uses > 0), max_uses_per_customer int CHECK (max_uses_per_customer > 0),
      active boolean NOT NULL DEFAULT true, deleted_at timestamptz, ${createdAt},
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (discount_type <> 'percent' OR discount_value <= 10000));
    CREATE TABLE deal_services (
      deal_id uuid NOT NULL REFERENCES deals(id) ON DELETE CASCADE, service_id uuid NOT NULL REFERENCES services(id),
      quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 99), position int NOT NULL DEFAULT 0,
      PRIMARY KEY (deal_id, service_id));

    CREATE TABLE discount_rules (
      ${id}, name text NOT NULL, type text NOT NULL CHECK (type IN ('fixed','percent')), value bigint NOT NULL CHECK (value > 0),
      condition text NOT NULL CHECK (condition IN ('every','first_visit','min_visits','every_nth_visit','min_spend','selected_customers')),
      threshold bigint NOT NULL DEFAULT 0 CHECK (threshold >= 0), min_amount bigint NOT NULL DEFAULT 0 CHECK (min_amount >= 0),
      max_discount bigint CHECK (max_discount > 0), start_date date, end_date date, priority int NOT NULL DEFAULT 0,
      active boolean NOT NULL DEFAULT true, deleted_at timestamptz, ${createdAt}, updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (type <> 'percent' OR value <= 10000));
    CREATE TABLE customer_discount_rules (
      rule_id uuid NOT NULL REFERENCES discount_rules(id) ON DELETE CASCADE,
      customer_id uuid NOT NULL REFERENCES customers(id), PRIMARY KEY (rule_id, customer_id));

    CREATE SEQUENCE receipt_seq;
    CREATE TABLE transactions (
      ${id}, number text NOT NULL UNIQUE, idempotency_key text NOT NULL UNIQUE, request_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), customer_id uuid NOT NULL REFERENCES customers(id),
      customer_name text NOT NULL, customer_phone text NOT NULL, staff_user_id uuid NOT NULL REFERENCES users(id),
      staff_name text NOT NULL, subtotal bigint NOT NULL CHECK (subtotal >= 0), deal_discount bigint NOT NULL CHECK (deal_discount >= 0),
      customer_discount bigint NOT NULL CHECK (customer_discount >= 0), manual_discount bigint NOT NULL CHECK (manual_discount >= 0),
      customer_rule_id uuid, customer_rule_name text, discount_order text NOT NULL, tax bigint NOT NULL CHECK (tax >= 0),
      tax_rate int NOT NULL, tax_inclusive boolean NOT NULL, total bigint NOT NULL CHECK (total >= 0),
      status text NOT NULL CHECK (status IN ('completed','partially_refunded','refunded','cancelled')),
      refunded bigint NOT NULL DEFAULT 0, manual_reason text NOT NULL DEFAULT '', cancel_reason text NOT NULL DEFAULT '',
      CHECK (refunded >= 0 AND refunded <= total),
      CHECK (total = subtotal - deal_discount - customer_discount - manual_discount + CASE WHEN tax_inclusive THEN 0 ELSE tax END));
    CREATE INDEX transactions_created_idx ON transactions (created_at);
    CREATE INDEX transactions_customer_idx ON transactions (customer_id, created_at DESC);

    CREATE TABLE transaction_items (
      ${id}, transaction_id uuid NOT NULL REFERENCES transactions(id), position int NOT NULL,
      type text NOT NULL CHECK (type IN ('service','deal')), ref_id uuid NOT NULL, name text NOT NULL,
      quantity int NOT NULL CHECK (quantity > 0), unit_price bigint NOT NULL, original bigint NOT NULL,
      deal_discount bigint NOT NULL, net bigint NOT NULL CHECK (net >= 0), components jsonb NOT NULL,
      UNIQUE (transaction_id, position));
    CREATE INDEX transaction_items_ref_idx ON transaction_items (type, ref_id);

    CREATE TABLE transaction_discounts (
      ${id}, transaction_id uuid NOT NULL REFERENCES transactions(id),
      kind text NOT NULL CHECK (kind IN ('deal','customer','manual')), amount bigint NOT NULL CHECK (amount > 0),
      rule_id uuid, rule_name text, details jsonb, applied_by uuid NOT NULL REFERENCES users(id),
      applied_by_name text NOT NULL, reason text, ${createdAt},
      UNIQUE (transaction_id, kind));

    CREATE TABLE payments (
      ${id}, transaction_id uuid NOT NULL REFERENCES transactions(id), method text NOT NULL, amount bigint NOT NULL,
      amount_received bigint NOT NULL, change bigint NOT NULL, reference text NOT NULL DEFAULT '',
      status text NOT NULL CHECK (status IN ('paid','refunded','partially_refunded','voided')),
      paid_at timestamptz NOT NULL DEFAULT now(), CHECK (amount_received >= amount));
    CREATE INDEX payments_tx_idx ON payments (transaction_id);

    CREATE TABLE refunds (
      ${id}, transaction_id uuid NOT NULL REFERENCES transactions(id), amount bigint NOT NULL CHECK (amount > 0),
      reason text NOT NULL, by_user_id uuid NOT NULL REFERENCES users(id), by_name text NOT NULL, ${createdAt});
    CREATE INDEX refunds_tx_idx ON refunds (transaction_id);
    CREATE INDEX refunds_created_idx ON refunds (created_at);

    CREATE TABLE receipts (
      transaction_id uuid PRIMARY KEY REFERENCES transactions(id), receipt_no text NOT NULL UNIQUE,
      print_count int NOT NULL DEFAULT 0, ${createdAt});
    CREATE TABLE receipt_prints (
      ${id}, transaction_id uuid NOT NULL REFERENCES transactions(id), user_id uuid NOT NULL REFERENCES users(id),
      user_name text NOT NULL, printed_at timestamptz NOT NULL DEFAULT now());

    CREATE TABLE attendance (
      ${id}, staff_id uuid NOT NULL REFERENCES staff(id), date date NOT NULL, check_in timestamptz NOT NULL,
      check_out timestamptz, source text NOT NULL CHECK (source IN ('biometric','manual','self')),
      out_source text CHECK (out_source IN ('biometric','manual','self')), remarks text NOT NULL DEFAULT '',
      reason text NOT NULL DEFAULT '', created_by uuid, created_by_name text NOT NULL DEFAULT '', ${createdAt},
      CHECK (check_out IS NULL OR check_out > check_in));
    CREATE INDEX attendance_staff_idx ON attendance (staff_id, check_in DESC);
    CREATE INDEX attendance_date_idx ON attendance (date);

    CREATE TABLE biometric_devices (
      ${id}, name text NOT NULL, type text NOT NULL CHECK (type IN ('generic','zkteco','simulator')),
      serial_number text NOT NULL UNIQUE, api_key_hash text NOT NULL, active boolean NOT NULL DEFAULT true,
      last_seen_at timestamptz, offline_notified boolean NOT NULL DEFAULT false, ${createdAt});
    CREATE TABLE biometric_identifiers (
      ${id}, device_id uuid NOT NULL REFERENCES biometric_devices(id) ON DELETE CASCADE, device_user_id text NOT NULL,
      staff_id uuid NOT NULL REFERENCES staff(id), UNIQUE (device_id, device_user_id), UNIQUE (device_id, staff_id));
    CREATE TABLE biometric_events (
      ${id}, device_id uuid NOT NULL REFERENCES biometric_devices(id), device_user_id text NOT NULL,
      occurred_at timestamptz NOT NULL, outcome text NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (device_id, device_user_id, occurred_at));
    CREATE TABLE device_commands (
      id serial PRIMARY KEY, device_id uuid NOT NULL REFERENCES biometric_devices(id) ON DELETE CASCADE,
      command text NOT NULL, sent_at timestamptz, result text, ${createdAt});

    CREATE TABLE expenses (
      ${id}, date date NOT NULL, category text NOT NULL, description text NOT NULL DEFAULT '',
      amount bigint NOT NULL CHECK (amount > 0), voided boolean NOT NULL DEFAULT false,
      created_by uuid NOT NULL REFERENCES users(id), created_by_name text NOT NULL, ${createdAt});
    CREATE INDEX expenses_date_idx ON expenses (date);

    CREATE TABLE products (
      ${id}, name text NOT NULL, category text NOT NULL DEFAULT '', unit text NOT NULL DEFAULT 'unit',
      stock int NOT NULL DEFAULT 0 CHECK (stock >= 0), low_stock_at int NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true, ${createdAt});
    CREATE TABLE stock_movements (
      ${id}, product_id uuid NOT NULL REFERENCES products(id), type text NOT NULL CHECK (type IN ('purchase','usage','adjust')),
      quantity int NOT NULL CHECK (quantity > 0), note text NOT NULL DEFAULT '', user_name text NOT NULL, ${createdAt});

    CREATE TABLE notifications (
      ${id}, type text NOT NULL, title text NOT NULL, body text NOT NULL, permission text, ${createdAt});
    CREATE INDEX notifications_created_idx ON notifications (created_at DESC);
    CREATE TABLE notification_reads (user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, read_at timestamptz NOT NULL);

    CREATE TABLE audit_logs (
      id bigserial PRIMARY KEY, user_id uuid, user_name text NOT NULL, module text NOT NULL, action text NOT NULL,
      record_id text NOT NULL DEFAULT '', before jsonb, after jsonb, ip text NOT NULL DEFAULT '', ${createdAt});
    CREATE INDEX audit_created_idx ON audit_logs (created_at DESC);

    CREATE TABLE system_settings (id int PRIMARY KEY CHECK (id = 1), data jsonb NOT NULL);
    `);

    // Financial history and the audit trail cannot be rewritten through the application.
    await q.query(`
    CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION '% on % is not allowed', TG_OP, TG_TABLE_NAME USING ERRCODE = '42501';
    END $$;

    CREATE FUNCTION guard_transaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (to_jsonb(NEW) - ARRAY['status','refunded','cancel_reason']) IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['status','refunded','cancel_reason']) THEN
        RAISE EXCEPTION 'completed transactions cannot be edited' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END $$;

    CREATE FUNCTION guard_payment_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
        RAISE EXCEPTION 'payments cannot be edited' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END $$;

    CREATE TRIGGER transactions_guard BEFORE UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION guard_transaction_update();
    CREATE TRIGGER payments_guard BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION guard_payment_update();
    `);
    for (const table of ['transactions', 'transaction_items', 'transaction_discounts', 'payments', 'refunds', 'receipts', 'receipt_prints', 'audit_logs']) {
      await q.query(`CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION forbid_change()`);
      await q.query(`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION forbid_change()`);
    }
    for (const table of ['transaction_items', 'transaction_discounts', 'refunds', 'receipt_prints', 'audit_logs']) {
      await q.query(`CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION forbid_change()`);
    }
  }

  async down(): Promise<void> {
    throw new Error('Dropping the schema would destroy financial records. Restore from a backup instead.');
  }
}
