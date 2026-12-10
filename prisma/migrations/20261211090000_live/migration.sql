-- Live updates (Phase 4 step 5, D-054). Each change that a screen shows sends a small
-- NOTIFY on the "tonx_live" channel. Postgres delivers a NOTIFY only when its transaction
-- commits (never for one that rolls back), so the API's live channel sees exactly what was
-- saved, from every code path, without each service having to remember to announce it.
-- Payloads carry ids and short codes only: the API looks up who may see what.

CREATE FUNCTION live_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payload jsonb;
BEGIN
  IF TG_TABLE_NAME = 'booking_events' THEN
    payload := jsonb_build_object(
      't', 'booking', 'id', NEW.id, 'b', NEW.booking_id, 'k', NEW.kind,
      'actor', CASE WHEN NEW.actor_type = 'driver' THEN NEW.actor_id END,
      'from', NEW.data ->> 'from');
  ELSIF TG_TABLE_NAME = 'booking_offers' THEN
    IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object(
      't', 'offer', 'id', NEW.id, 'b', NEW.booking_id, 'd', NEW.driver_id, 's', NEW.status);
  ELSIF TG_TABLE_NAME = 'trip_messages' THEN
    payload := jsonb_build_object('t', 'chat', 'id', NEW.id, 'b', NEW.booking_id);
  ELSIF TG_TABLE_NAME = 'driver_presence' THEN
    -- Only a new accepted position or going on/offline; offer bookkeeping is not news.
    IF TG_OP = 'UPDATE'
       AND NEW.online IS NOT DISTINCT FROM OLD.online
       AND NEW.received_at IS NOT DISTINCT FROM OLD.received_at THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object(
      't', 'pos', 'd', NEW.driver_id, 'on', NEW.online,
      'was', CASE WHEN TG_OP = 'UPDATE' THEN OLD.online ELSE false END,
      'lat', NEW.lat, 'lng', NEW.lng, 'h', NEW.heading, 'at', NEW.received_at);
  ELSIF TG_TABLE_NAME = 'sessions' THEN
    IF NEW.revoked_at IS NULL OR OLD.revoked_at IS NOT NULL THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object('t', 'session', 's', NEW.id);
  ELSE
    RETURN NULL;
  END IF;
  PERFORM pg_notify('tonx_live', payload::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER booking_events_live AFTER INSERT ON "booking_events"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
CREATE TRIGGER booking_offers_live AFTER INSERT OR UPDATE OF status ON "booking_offers"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
CREATE TRIGGER trip_messages_live AFTER INSERT ON "trip_messages"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
CREATE TRIGGER driver_presence_live AFTER INSERT OR UPDATE ON "driver_presence"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
CREATE TRIGGER sessions_live AFTER UPDATE OF revoked_at ON "sessions"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
