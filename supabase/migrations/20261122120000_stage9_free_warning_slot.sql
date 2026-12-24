-- Etapa 9 · T-030: el aviso de los mensajes gratis sale exactamente una vez también con envíos simultáneos.
-- Aditiva: reemplaza solo el cuerpo de nexo.reserve_meta_message (misma firma, mismo dueño nexo_meter y permisos).
-- Mismo patrón que la etapa 8: el ejecutor es miembro de nexo_meter solo durante el reemplazo.
DO $$ BEGIN EXECUTE format('GRANT nexo_meter TO %I',current_user); END $$;
CREATE OR REPLACE FUNCTION nexo.reserve_meta_message(p_owner uuid,p_outgoing uuid,p_attempt integer,p_phone text)
RETURNS TABLE(decision text,warn_free boolean,warn_paid boolean,final_notice boolean,period text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE pol nexo.meta_budget_policy; g nexo.meta_periods; o nexo.meta_owner_periods; lim nexo.meta_owner_limits;
 key text; terminal boolean; warning boolean; crossing boolean; held boolean; prev nexo.meta_charges; price bigint; olimit bigint; owarn bigint; keep bigint; p text;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true) OR p_attempt IS NULL OR p_attempt<=0
  OR NOT EXISTS(SELECT 1 FROM nexo.users WHERE id=p_owner AND status='active') THEN
  RAISE EXCEPTION 'meta_reservation_denied' USING ERRCODE='42501';
 END IF;
 SELECT notification_key INTO key FROM nexo.outgoing_messages WHERE id=p_outgoing AND owner_id=p_owner AND phone_number_id=p_phone;
 IF NOT FOUND THEN RAISE EXCEPTION 'meta_reservation_denied' USING ERRCODE='42501'; END IF;
 SELECT * INTO pol FROM nexo.meta_budget_policy WHERE scope='global';
 IF NOT FOUND THEN RETURN QUERY SELECT 'unconfigured'::text,false,false,false,''::text; RETURN; END IF;
 p:=nexo.meta_period(pol.billing_timezone);
 terminal:=key LIKE 'meta:final:%';
 warning:=key LIKE 'meta:freewarn:%' OR key LIKE 'meta:paidwarn:%';
 SELECT * INTO prev FROM nexo.meta_charges WHERE outgoing_id=p_outgoing AND attempt=p_attempt;
 IF FOUND THEN RETURN QUERY SELECT prev.tier,false,false,false,prev.period; RETURN; END IF;
 -- Orden de bloqueo fijo: global y después usuario.
 INSERT INTO nexo.meta_periods(phone_number_id,period) VALUES(p_phone,p) ON CONFLICT DO NOTHING;
 SELECT * INTO g FROM nexo.meta_periods WHERE phone_number_id=p_phone AND meta_periods.period=p FOR UPDATE;
 INSERT INTO nexo.meta_owner_periods(owner_id,period) VALUES(p_owner,p) ON CONFLICT DO NOTHING;
 SELECT * INTO o FROM nexo.meta_owner_periods WHERE owner_id=p_owner AND meta_owner_periods.period=p FOR UPDATE;
 -- El aviso gratis tiene su lugar guardado: sale aunque un mensaje normal ya haya agotado el período.
 IF o.exhausted_at IS NOT NULL AND NOT terminal AND NOT (key LIKE 'meta:freewarn:%' AND g.free_used+2<=pol.free_service_limit) THEN
  UPDATE nexo.meta_owner_periods SET final_notice_at=coalesce(final_notice_at,now()) WHERE owner_id=p_owner AND meta_owner_periods.period=p;
  RETURN QUERY SELECT 'exhausted'::text,false,false,o.final_notice_at IS NULL,p; RETURN;
 END IF;
 -- Un mensaje normal deja lugar para el aviso final y, si cruza el umbral, también para el aviso que lo anuncia.
 crossing:=NOT terminal AND NOT warning AND g.free_warned_at IS NULL AND g.free_used+1>=pol.free_service_warn;
 -- Etapa 9 (T-030): el lugar del aviso gratis queda guardado hasta que el aviso mismo se reserva. Antes solo se contaba
 -- en el mensaje que cruzaba el umbral, y con envíos simultáneos los mensajes normales lo ocupaban: el aviso se perdía.
 held:=NOT terminal AND NOT warning AND g.free_warned_at IS NOT NULL AND EXISTS(
  SELECT 1 FROM nexo.outgoing_messages w WHERE w.phone_number_id=p_phone AND w.notification_key='meta:freewarn:'||p
   AND NOT EXISTS(SELECT 1 FROM nexo.meta_charges mc WHERE mc.outgoing_id=w.id));
 IF g.free_used+1+(CASE WHEN terminal THEN 0 ELSE 1 END)+(CASE WHEN crossing OR held THEN 1 ELSE 0 END)<=pol.free_service_limit THEN
  UPDATE nexo.meta_periods SET free_used=free_used+1,free_warned_at=CASE WHEN crossing THEN now() ELSE free_warned_at END
   WHERE phone_number_id=p_phone AND meta_periods.period=p;
  INSERT INTO nexo.meta_charges(outgoing_id,attempt,owner_id,phone_number_id,period,tier) VALUES(p_outgoing,p_attempt,p_owner,p_phone,p,'free');
  RETURN QUERY SELECT 'free'::text,crossing,false,false,p; RETURN;
 END IF;
 price:=coalesce(pol.service_price_micros,pol.unknown_price_micros);
 SELECT * INTO lim FROM nexo.meta_owner_limits WHERE owner_id=p_owner;
 olimit:=least(coalesce(lim.paid_limit_micros,pol.paid_limit_micros),pol.paid_limit_micros);
 owarn:=least(coalesce(lim.paid_warn_micros,pol.paid_warn_micros),olimit);
 -- Lo que se guarda para el aviso final: nada si el tramo gratuito todavía lo cubre.
 keep:=CASE WHEN terminal OR g.free_used<pol.free_service_limit THEN 0 ELSE price END;
 crossing:=NOT terminal AND NOT warning AND o.paid_warned_at IS NULL AND o.paid_reserved_micros+o.paid_confirmed_micros+price>=owarn;
 keep:=keep+CASE WHEN crossing THEN price ELSE 0 END;
 IF g.paid_reserved_micros+g.paid_confirmed_micros+price+keep>pol.paid_limit_micros
  OR o.paid_reserved_micros+o.paid_confirmed_micros+price+keep>olimit THEN
  UPDATE nexo.meta_owner_periods SET exhausted_at=coalesce(exhausted_at,now()),final_notice_at=coalesce(final_notice_at,now())
   WHERE owner_id=p_owner AND meta_owner_periods.period=p;
  RETURN QUERY SELECT 'exhausted'::text,false,false,(o.final_notice_at IS NULL AND NOT terminal),p; RETURN;
 END IF;
 UPDATE nexo.meta_periods SET paid_reserved_micros=paid_reserved_micros+price WHERE phone_number_id=p_phone AND meta_periods.period=p;
 UPDATE nexo.meta_owner_periods SET paid_reserved_micros=paid_reserved_micros+price,
  paid_warned_at=CASE WHEN crossing THEN now() ELSE paid_warned_at END
  WHERE owner_id=p_owner AND meta_owner_periods.period=p;
 INSERT INTO nexo.meta_charges(outgoing_id,attempt,owner_id,phone_number_id,period,tier,amount_micros) VALUES(p_outgoing,p_attempt,p_owner,p_phone,p,'paid',price);
 RETURN QUERY SELECT 'paid'::text,false,crossing,false,p;
END $$;
DO $$ BEGIN EXECUTE format('REVOKE nexo_meter FROM %I',current_user); END $$;
