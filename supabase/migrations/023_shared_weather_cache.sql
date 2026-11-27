-- Clima compartilhado: leitura publica, atualizacao exclusiva do servidor.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.weather_cache (
  city_slug text PRIMARY KEY REFERENCES public.cities(slug),
  temperature_c double precision NOT NULL CHECK (temperature_c BETWEEN -100 AND 70),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 200),
  condition_code integer NOT NULL,
  is_day boolean NOT NULL,
  observed_at timestamptz NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.weather_refresh_control (
  city_slug text PRIMARY KEY CHECK (city_slug = 'ipueiras'),
  lease_token uuid,
  lease_until timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_success_at timestamptz
);
INSERT INTO public.weather_refresh_control(city_slug) VALUES ('ipueiras');
ALTER TABLE public.weather_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.weather_refresh_control ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.weather_cache, public.weather_refresh_control FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.weather_cache TO anon, authenticated;
GRANT ALL ON public.weather_cache, public.weather_refresh_control TO service_role;
CREATE POLICY "Public can read Ipueiras weather" ON public.weather_cache
FOR SELECT TO anon, authenticated USING (
  city_slug = 'ipueiras' AND EXISTS (
    SELECT 1 FROM public.cities c WHERE c.slug = weather_cache.city_slug AND c.is_active
  )
);

CREATE FUNCTION public.claim_weather_refresh() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE token uuid;
BEGIN
  UPDATE public.weather_refresh_control SET
    lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes',
    next_attempt_at = now() + interval '10 minutes', last_attempt_at = now()
  WHERE city_slug = 'ipueiras' AND next_attempt_at <= now()
    AND (lease_until IS NULL OR lease_until <= now())
  RETURNING lease_token INTO token;
  RETURN token;
END $$;

CREATE FUNCTION public.complete_weather_refresh(
  p_token uuid, p_temperature_c double precision, p_description text,
  p_condition_code integer, p_is_day boolean, p_observed_at timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.weather_refresh_control
    WHERE city_slug = 'ipueiras' AND lease_token = p_token AND lease_until > now()
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Lease invalido'; END IF;
  IF p_observed_at IS NULL OR p_observed_at < now() - interval '24 hours'
    OR p_observed_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'Observacao invalida';
  END IF;
  IF EXISTS (SELECT 1 FROM public.weather_cache WHERE city_slug = 'ipueiras' AND observed_at > p_observed_at) THEN
    RAISE EXCEPTION 'Observacao anterior ao cache';
  END IF;
  INSERT INTO public.weather_cache(city_slug, temperature_c, description, condition_code, is_day, observed_at, refreshed_at)
  VALUES ('ipueiras', p_temperature_c, p_description, p_condition_code, p_is_day, p_observed_at, now())
  ON CONFLICT (city_slug) DO UPDATE SET
    temperature_c = excluded.temperature_c, description = excluded.description,
    condition_code = excluded.condition_code, is_day = excluded.is_day,
    observed_at = excluded.observed_at, refreshed_at = excluded.refreshed_at;
  UPDATE public.weather_refresh_control SET lease_token = NULL, lease_until = NULL,
    last_success_at = now(), next_attempt_at = now() + interval '119 minutes'
  WHERE city_slug = 'ipueiras' AND lease_token = p_token;
  -- Margem de 1 minuto para a variacao de duracao entre agendamentos de 2 horas.
END $$;

CREATE FUNCTION public.fail_weather_refresh(p_token uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.weather_refresh_control SET lease_token = NULL, lease_until = NULL
  WHERE city_slug = 'ipueiras' AND lease_token = p_token;
$$;
REVOKE ALL ON FUNCTION public.claim_weather_refresh() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_weather_refresh(uuid,double precision,text,integer,boolean,timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_weather_refresh(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_weather_refresh() TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_weather_refresh(uuid,double precision,text,integer,boolean,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_weather_refresh(uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
