-- PrairieTest card-lookup API: optional student photo, gated per token.
--
-- Spec: docs/cbtf-proctoring/prairietest-card-lookup-api.md.
--
-- A caller may send "include_photo": true to prairietest-card-lookup and get the student's photo
-- back as base64, for display at check-in. Only a token created with allow_photo may ask; any other
-- token gets 403 photo_not_permitted. Tokens made before this migration keep allow_photo = false.
-- The audit log records whether a photo was returned; it never stores photo bytes.

-- ---------------------------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.testing_center_api_tokens
  ADD COLUMN allow_photo boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.testing_center_api_tokens.allow_photo IS
  'When true, a call with this token may ask for the student''s photo ("include_photo": true). Set at creation only.';

-- The table's immutability triggers fire on UPDATE, DELETE and TRUNCATE, not on ALTER TABLE or
-- INSERT, so adding a column with a constant default leaves existing rows and new inserts alone.
ALTER TABLE public.testing_center_api_lookup_events
  ADD COLUMN photo_returned boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.testing_center_api_lookup_events.photo_returned IS
  'True when the response carried the student''s photo. The photo itself is never stored.';

-- Center admins read every token column except token_hash (20261221030000 granted the others).
GRANT SELECT (allow_photo) ON public.testing_center_api_tokens TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. create_testing_center_api_token gains p_allow_photo
-- ---------------------------------------------------------------------------------------------
-- The old three-argument function is dropped so that exactly one signature exists; callers that
-- omit p_allow_photo get a token without photo access, as before.

DROP FUNCTION public.create_testing_center_api_token(bigint, text, cidr[]);

CREATE FUNCTION public.create_testing_center_api_token(
  p_testing_center_id bigint,
  p_label text,
  p_allowed_cidrs cidr[] DEFAULT NULL,
  p_allow_photo boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token text;
  v_id uuid;
  v_label text := btrim(coalesce(p_label, ''));
  v_cidrs cidr[] := CASE WHEN cardinality(p_allowed_cidrs) > 0 THEN p_allowed_cidrs ELSE NULL END;
BEGIN
  IF p_testing_center_id IS NULL
     OR p_testing_center_id NOT IN (SELECT public.user_testing_center_ids('center_admin')) THEN
    RAISE EXCEPTION 'Not authorized to manage API tokens for this testing center' USING ERRCODE = '42501';
  END IF;
  IF char_length(v_label) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'label must be between 1 and 100 characters' USING ERRCODE = '22023';
  END IF;
  IF v_cidrs IS NOT NULL AND (cardinality(v_cidrs) > 50 OR array_position(v_cidrs, NULL) IS NOT NULL) THEN
    RAISE EXCEPTION 'allowed_cidrs must hold at most 50 networks and no NULLs' USING ERRCODE = '22023';
  END IF;

  -- Serialize token creation per center so the cap below cannot be raced past.
  PERFORM 1 FROM public.testing_centers tc WHERE tc.id = p_testing_center_id FOR UPDATE;
  IF (SELECT count(*) FROM public.testing_center_api_tokens t
      WHERE t.testing_center_id = p_testing_center_id AND t.revoked_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'This testing center already has 20 active API tokens. Revoke one first.'
      USING ERRCODE = '22023';
  END IF;

  v_token := 'ptc_' || pg_catalog.encode(extensions.gen_random_bytes(20), 'hex');

  INSERT INTO public.testing_center_api_tokens
    (testing_center_id, label, token_hash, token_prefix, allowed_cidrs, allow_photo, created_by)
  VALUES (
    p_testing_center_id,
    v_label,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_token, 'UTF8')), 'hex'),
    pg_catalog.left(v_token, 12),
    v_cidrs,
    coalesce(p_allow_photo, false),
    auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('id', v_id, 'token', v_token, 'token_prefix', pg_catalog.left(v_token, 12));
END;
$$;

REVOKE ALL ON FUNCTION public.create_testing_center_api_token(bigint, text, cidr[], boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_testing_center_api_token(bigint, text, cidr[], boolean)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.create_testing_center_api_token(bigint, text, cidr[], boolean) IS
  'Create a prairietest-card-lookup bearer token for a testing center (center admins and platform admins). p_allow_photo lets the token ask for student photos. Returns { id, token, token_prefix }; the token is shown only this once.';

-- ---------------------------------------------------------------------------------------------
-- 3. authenticate_testing_center_api_token also returns allow_photo
-- ---------------------------------------------------------------------------------------------
-- The return type changes, so the function is dropped and recreated. Body otherwise unchanged.

DROP FUNCTION public.authenticate_testing_center_api_token(text, text);

CREATE FUNCTION public.authenticate_testing_center_api_token(p_token_hash text, p_request_ip text DEFAULT NULL)
RETURNS TABLE (
  token_id uuid,
  testing_center_id bigint,
  ip_allowed boolean,
  center_enabled boolean,
  hid_config jsonb,
  allow_photo boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_ip inet;
BEGIN
  IF p_request_ip IS NOT NULL AND pg_catalog.pg_input_is_valid(p_request_ip, 'inet') THEN
    v_ip := p_request_ip::inet;
  END IF;

  RETURN QUERY
  SELECT t.id,
         t.testing_center_id,
         (t.allowed_cidrs IS NULL
          OR (v_ip IS NOT NULL AND EXISTS (SELECT 1 FROM pg_catalog.unnest(t.allowed_cidrs) c WHERE v_ip <<= c))),
         tc.enabled,
         tc.hid_config,
         t.allow_photo
  FROM public.testing_center_api_tokens t
  JOIN public.testing_centers tc ON tc.id = t.testing_center_id
  WHERE t.token_hash = p_token_hash
    AND t.revoked_at IS NULL;

  UPDATE public.testing_center_api_tokens t
  SET last_used_at = pg_catalog.now()
  FROM public.testing_centers tc
  WHERE t.token_hash = p_token_hash
    AND t.revoked_at IS NULL
    AND tc.id = t.testing_center_id
    AND tc.enabled
    AND (t.allowed_cidrs IS NULL
         OR (v_ip IS NOT NULL AND EXISTS (SELECT 1 FROM pg_catalog.unnest(t.allowed_cidrs) c WHERE v_ip <<= c)))
    AND (t.last_used_at IS NULL OR t.last_used_at < pg_catalog.now() - interval '1 minute');
END;
$$;

REVOKE ALL ON FUNCTION public.authenticate_testing_center_api_token(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authenticate_testing_center_api_token(text, text) TO service_role;

COMMENT ON FUNCTION public.authenticate_testing_center_api_token(text, text) IS
  'Service role only: the unrevoked prairietest-card-lookup token with this SHA-256 hash, whether the caller address is allowed, whether it may ask for photos, and its center''s state and hid_config. Bumps last_used_at for an accepted call.';
