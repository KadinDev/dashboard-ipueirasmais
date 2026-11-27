// PostgreSQL real em WASM; nao conecta ao Supabase. Instalar PGlite em pasta de testes.
// WEATHER_VALIDATION_DIR deve apontar a pasta com node_modules/@electric-sql/pglite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

test('weather migration: permissions, atomic lease, failures and cache preservation', async () => {
  assert.ok(process.env.WEATHER_VALIDATION_DIR, 'Configure WEATHER_VALIDATION_DIR');
  const module = pathToFileURL(path.join(process.env.WEATHER_VALIDATION_DIR,
    'node_modules/@electric-sql/pglite/dist/index.js'));
  const { PGlite } = await import(module.href);
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      CREATE TABLE public.cities(slug text UNIQUE, is_active boolean);
      INSERT INTO public.cities VALUES ('ipueiras', true);
      GRANT SELECT ON public.cities TO anon, authenticated;
    `);
    await db.exec(await readFile(new URL('../migrations/023_shared_weather_cache.sql', import.meta.url), 'utf8'));
    const first = (await db.query('SELECT public.claim_weather_refresh() AS token')).rows[0].token;
    assert.ok(first);
    assert.equal((await db.query('SELECT public.claim_weather_refresh() AS token')).rows[0].token, null);
    await db.query(`SELECT public.complete_weather_refresh($1,30,'Nublado',1003,true,now())`, [first]);
    assert.equal((await db.query('SELECT public.claim_weather_refresh() AS token')).rows[0].token, null);
    await db.exec('SET ROLE anon');
    assert.equal((await db.query('SELECT temperature_c FROM public.weather_cache')).rows[0].temperature_c, 30);
    await assert.rejects(db.exec("UPDATE public.weather_cache SET description='tampered'"));
    await assert.rejects(db.exec('SELECT * FROM public.weather_refresh_control'));
    await assert.rejects(db.exec('SELECT public.claim_weather_refresh()'));
    await db.exec('RESET ROLE; SET ROLE authenticated');
    await assert.rejects(db.exec('SELECT public.claim_weather_refresh()'));
    await assert.rejects(db.exec("DELETE FROM public.weather_cache"));
    await db.exec(`RESET ROLE; UPDATE public.weather_refresh_control SET next_attempt_at=now()-interval '1 minute'`);
    const second = (await db.query('SELECT public.claim_weather_refresh() AS token')).rows[0].token;
    assert.ok(second && second !== first);
    await assert.rejects(db.query(`SELECT public.complete_weather_refresh($1,20,'Invalid',1000,true,now())`, [first]));
    await db.query('SELECT public.fail_weather_refresh($1)', [second]);
    assert.equal((await db.query('SELECT temperature_c FROM public.weather_cache')).rows[0].temperature_c, 30);
    assert.equal((await db.query('SELECT public.claim_weather_refresh() AS token')).rows[0].token, null);
    await db.exec("UPDATE public.weather_refresh_control SET next_attempt_at=now()-interval '1 minute'");
    const third = (await db.query('SELECT public.claim_weather_refresh() AS token')).rows[0].token;
    await assert.rejects(db.query(`SELECT public.complete_weather_refresh($1,20,'Old',1000,true,now()-interval '2 days')`, [third]));
    assert.equal((await db.query('SELECT description FROM public.weather_cache')).rows[0].description, 'Nublado');
    await db.exec('SET ROLE service_role');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.weather_refresh_control')).rows[0].n, 1);
    await db.exec(`RESET ROLE;
      CREATE SCHEMA vault; CREATE SCHEMA cron; CREATE SCHEMA net;
      CREATE TABLE vault.decrypted_secrets(name text, decrypted_secret text);
      INSERT INTO vault.decrypted_secrets VALUES ('weather_cron_secret','test-secret-with-more-than-thirty-two-characters');
      CREATE TABLE cron.job(jobname text PRIMARY KEY, schedule text, command text);
      CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS $$
        INSERT INTO cron.job VALUES ($1,$2,$3) ON CONFLICT(jobname) DO UPDATE
        SET schedule=excluded.schedule,command=excluded.command RETURNING 1::bigint;
      $$;
      CREATE TABLE net.test_requests(url text, headers jsonb);
      CREATE FUNCTION net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer)
      RETURNS bigint LANGUAGE sql AS $$ INSERT INTO net.test_requests VALUES ($1,$2) RETURNING 1::bigint $$;
    `);
    // Simula somente extensoes externas; o SQL do agendamento executa no PostgreSQL.
    const scheduleSql = (await readFile(new URL('../migrations/024_schedule_shared_weather.sql', import.meta.url), 'utf8'))
      .replace(/^CREATE EXTENSION[^;]+;/gm, '');
    await db.exec(scheduleSql);
    await db.exec(scheduleSql);
    const jobs = (await db.query('SELECT * FROM cron.job')).rows;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].schedule, '7 */2 * * *');
    assert.ok(!jobs[0].command.includes('test-secret-with-more'));
    await db.exec(jobs[0].command);
    const queued = (await db.query('SELECT * FROM net.test_requests')).rows[0];
    assert.ok(queued.url.endsWith('/functions/v1/refresh-weather'));
    assert.equal(queued.headers['x-weather-cron-secret'], 'test-secret-with-more-than-thirty-two-characters');
  } finally { await db.close(); }
});
