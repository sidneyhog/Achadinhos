import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import bcrypt from "bcryptjs";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

export const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
  const result = await pool.query(text, params);
  return result.rows as T[];
};

export const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
  const rows = await q<T>(text, params);
  return rows[0] ?? null;
};

/** Roda `fn` dentro de BEGIN/COMMIT no mesmo cliente; qualquer erro faz ROLLBACK. */
export const withTransaction = async <T>(fn: (tx: { q: typeof q; one: typeof one }) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  const txq = async <R = Record<string, unknown>>(text: string, params: unknown[] = []) => (await client.query(text, params)).rows as R[];
  const txone = async <R = Record<string, unknown>>(text: string, params: unknown[] = []) => (await txq<R>(text, params))[0] ?? null;
  try {
    await client.query("BEGIN");
    const result = await fn({ q: txq, one: txone });
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
};

export const migrate = async () => {
  const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "schema.sql"), "utf8");
  await pool.query(schema);
  await pool.query(`
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS benefits TEXT NOT NULL DEFAULT '';
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS pay_links JSONB NOT NULL DEFAULT '{}'::jsonb;
    -- Cortesia: a empresa não é cobrada (não vence, não é suspensa, sem aviso de cobrança).
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS courtesy BOOLEAN NOT NULL DEFAULT false;
    -- Cancelamento pedido pelo cliente: o plano vale até o fim do período pago e não há mais aviso de cobrança.
    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS canceled_at TIMESTAMPTZ;
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS quarterly_cents INTEGER;
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS semiannual_cents INTEGER;
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_posts_per_month INTEGER;
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS connected_at TIMESTAMPTZ;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS qr_at TIMESTAMPTZ;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS send_cadence JSONB NOT NULL DEFAULT '{}';
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS interval_seconds INTEGER;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS posts_per_cycle INTEGER;
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS tracked_links BOOLEAN NOT NULL DEFAULT TRUE;
    CREATE INDEX IF NOT EXISTS posts_click_token ON posts (click_token);
    -- Um registro por clique contado: dá para saber cliques de hoje, da semana e de cada publicação no período.
    CREATE TABLE IF NOT EXISTS post_clicks (
      id BIGSERIAL PRIMARY KEY,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      company_id INTEGER NOT NULL,
      clicked_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS post_clicks_company_time ON post_clicks (company_id, clicked_at DESC);
    CREATE INDEX IF NOT EXISTS post_clicks_post ON post_clicks (post_id);
    CREATE INDEX IF NOT EXISTS posts_company_status_created ON posts (company_id, status, created_at DESC);
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS ext_key_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS ml_cookie_synced_at TIMESTAMPTZ;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS status_enabled BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS status_per_day INTEGER NOT NULL DEFAULT 6;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS status_gap_minutes INTEGER NOT NULL DEFAULT 60;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS status_cadence JSONB NOT NULL DEFAULT '{}';
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS status_per_cycle INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS status_stores JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS address_book_synced_at TIMESTAMPTZ;
    ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS reset_auth BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS partners (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL UNIQUE,
      percent INTEGER NOT NULL DEFAULT 20,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      notes TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS partner_payouts (
      id SERIAL PRIMARY KEY,
      partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      amount_cents INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS partner_since TIMESTAMPTZ;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS partner_cents INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'efi';
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS tax_id TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS wa_address_book (
      whatsapp_id INTEGER NOT NULL,
      jid TEXT NOT NULL,
      lid TEXT,
      phone TEXT,
      name TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (whatsapp_id, jid)
    );
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS whatsapp_id INTEGER;
    ALTER TABLE groups DROP CONSTRAINT IF EXISTS groups_company_id_group_jid_key;
    CREATE UNIQUE INDEX IF NOT EXISTS groups_company_whatsapp_jid ON groups (company_id, whatsapp_id, group_jid);
    UPDATE posts p
       SET whatsapp_id = g.whatsapp_id
      FROM groups g
     WHERE p.whatsapp_id IS NULL
       AND p.company_id = g.company_id
       AND p.group_jid = g.group_jid
       AND g.whatsapp_id IS NOT NULL
       AND p.group_jid NOT LIKE 'telegram:%';
    ALTER TABLE audience_jobs ADD COLUMN IF NOT EXISTS source_group_jid TEXT NOT NULL DEFAULT '';
    ALTER TABLE audience_jobs ADD COLUMN IF NOT EXISTS source_group_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE audience_jobs ADD COLUMN IF NOT EXISTS source_members INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE audience_jobs ADD COLUMN IF NOT EXISTS source_admins INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS ip TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS platform_settings (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      efi_client_id TEXT NOT NULL DEFAULT '',
      efi_client_secret_enc TEXT NOT NULL DEFAULT '',
      efi_pix_key TEXT NOT NULL DEFAULT '',
      efi_sandbox BOOLEAN NOT NULL DEFAULT TRUE,
      efi_webhook_url TEXT NOT NULL DEFAULT '',
      trial_days_default INTEGER NOT NULL DEFAULT 7,
      warn_days TEXT NOT NULL DEFAULT '7,3,1',
      block_after_days INTEGER NOT NULL DEFAULT 3,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT '';
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS smtp_host TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS smtp_port INTEGER NOT NULL DEFAULT 587;
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS smtp_user TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS smtp_pass_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS smtp_from TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS pagbank_token_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS pagbank_sandbox BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS public_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS short_url TEXT NOT NULL DEFAULT '';
    -- Empresa cujo WhatsApp conectado manda a cobrança da mensalidade aos clientes (padrão: a 1, do dono da plataforma).
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS billing_company_id INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS amazon_sources TEXT NOT NULL DEFAULT '';
    -- Conta do Mercado Livre conectada à plataforma (OAuth): o token do app deixou de ver preço em 16/12/2026.
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS ml_user_refresh_enc TEXT NOT NULL DEFAULT '';
    -- Asaas: chave da API e token do webhook cifrados; cliente do Asaas de cada empresa.
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS asaas_key_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS asaas_sandbox BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS asaas_webhook_token_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS asaas_customer_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS ml_user_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS ml_user_nick TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS ml_user_connected_at TIMESTAMPTZ;
    ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS ml_user_error TEXT NOT NULL DEFAULT '';
    INSERT INTO platform_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS notices (
      id SERIAL PRIMARY KEY,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'panel',
      status TEXT NOT NULL DEFAULT 'open',
      detail TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ,
      UNIQUE (company_id, kind)
    );
    CREATE TABLE IF NOT EXISTS testimonials (
      id SERIAL PRIMARY KEY,
      author TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      quote TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS api_keys (
      id SERIAL PRIMARY KEY,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT 'Principal',
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS coupons (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'percent',
      percent INTEGER,
      amount_cents INTEGER,
      plan_slug TEXT NOT NULL DEFAULT '',
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Fila central de promoções lidas dos canais públicos do Telegram (Fontes da Amazon). Vale para todas as empresas.
    CREATE TABLE IF NOT EXISTS source_offers (
      marketplace TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      original_price_cents INTEGER,
      image_url TEXT,
      source TEXT NOT NULL,
      post_id TEXT NOT NULL DEFAULT '',
      posted_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (marketplace, external_id)
    );
    CREATE INDEX IF NOT EXISTS source_offers_expires ON source_offers (marketplace, expires_at DESC);
    CREATE TABLE IF NOT EXISTS source_channels (
      name TEXT PRIMARY KEY,
      last_read_at TIMESTAMPTZ,
      last_error TEXT,
      last_found INTEGER NOT NULL DEFAULT 0
    );
    -- Produtos que a empresa mandou pelo botão da extensão (Amazon). Valem até expires_at: preço da Amazon muda no dia.
    CREATE TABLE IF NOT EXISTS extension_offers (
      id SERIAL PRIMARY KEY,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      marketplace TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      original_price_cents INTEGER,
      image_url TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (company_id, marketplace, external_id)
    );
  `);
  const email = (process.env.ADMIN_EMAIL || "admin@achadinhos.local").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  const exists = await one("SELECT id FROM users WHERE email = $1", [email]);
  if (!exists) {
    // Sem senha não cria o super admin: uma senha padrão conhecida num domínio público entrega o painel inteiro.
    if (password.length < 8) {
      console.error("O super admin não foi criado: defina ADMIN_PASSWORD (8 caracteres ou mais) e reinicie.");
      return;
    }
    const hash = await bcrypt.hash(password, 10);
    // API e worker rodam migrate ao mesmo tempo; ON CONFLICT evita que um deles caia ao criar o mesmo usuário.
    await pool.query(
      "INSERT INTO users (company_id, name, email, password_hash, role) VALUES (NULL, $1, $2, $3, 'superadmin') ON CONFLICT (email) DO NOTHING",
      ["Super Admin", email, hash]
    );
  }
};

export const audit = async (companyId: number | null, userId: number | null, action: string, summary: string, ip = "") => {
  await pool.query(
    "INSERT INTO audit_logs (company_id, user_id, action, summary, ip) VALUES ($1, $2, $3, $4, $5)",
    [companyId, userId, action, summary.slice(0, 500), ip.slice(0, 80)]
  );
};
