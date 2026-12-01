const { Client } = require('pg');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const url = process.env.ADMIN_DATABASE_URL;
  const password = process.env.APP_DB_PASSWORD;
  if (!url || !password || password.length < 16) throw new Error('ADMIN_DATABASE_URL and APP_DB_PASSWORD (min 16 chars) are required');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(79138241)");
    // The migration role, never the HTTP application, has DDL privileges.
    const role = await client.query("SELECT rolname FROM pg_roles WHERE rolname='marketplace_app'");
    if (!role.rowCount) {
      const { rows } = await client.query("SELECT format('CREATE ROLE marketplace_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT PASSWORD %L', $1::text) AS sql", [password]);
      await client.query(rows[0].sql);
    }
    const permissions = await client.query("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit, (SELECT count(*)::int FROM pg_auth_members WHERE member = p.oid) AS memberships FROM pg_roles p WHERE rolname='marketplace_app'");
    const p = permissions.rows[0];
    if (p.rolsuper || p.rolbypassrls || p.rolcreaterole || p.rolcreatedb || p.rolinherit || p.memberships) throw new Error('marketplace_app role is overprivileged');
    await client.query('CREATE TABLE IF NOT EXISTS public.marketplace_schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of fs.readdirSync(path.join(__dirname, '../migrations')).filter(n => n.endsWith('.sql')).sort()) {
      const applied = await client.query('SELECT 1 FROM public.marketplace_schema_migrations WHERE name=$1', [name]);
      if (applied.rowCount) continue;
      await client.query(fs.readFileSync(path.join(__dirname, '../migrations', name), 'utf8'));
      await client.query('INSERT INTO public.marketplace_schema_migrations(name) VALUES ($1)', [name]);
      console.log('Applied', name);
    }
    if (process.env.SEED_DEMO === 'true') {
      await client.query(`INSERT INTO marketplace.tenants(id,name) VALUES
        ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','Vendor A'),
        ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','Vendor B') ON CONFLICT DO NOTHING`);
      await client.query(`INSERT INTO marketplace.items(tenant_id,id,name,available,unit_price,currency) VALUES
        ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','11111111-1111-4111-8111-111111111111','Flash-sale meal',2,500,'USD'),
        ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','11111111-1111-4111-8111-111111111111','Vendor B meal',10,700,'USD')
        ON CONFLICT DO NOTHING`);
    }
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { await client.end(); }
}
main().catch(err => { console.error('Migration failed:', err.message); process.exitCode = 1; });
