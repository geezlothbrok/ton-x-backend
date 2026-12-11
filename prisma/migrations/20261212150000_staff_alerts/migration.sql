-- Staff alerts (D-054 live channel): a new complaint, a new message from the person on a
-- complaint, and a new message from the person in a support chat reach the staff who may
-- see them at once, instead of on the desk's next refresh. Payloads carry ids only: never
-- the text, never who wrote it.

CREATE OR REPLACE FUNCTION live_notify() RETURNS trigger LANGUAGE plpgsql AS $$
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
  ELSIF TG_TABLE_NAME = 'notifications' THEN
    payload := jsonb_build_object(
      't', 'note', 'id', NEW.id, 'u', NEW.user_id, 'a', NEW.app, 'k', NEW.kind);
  ELSIF TG_TABLE_NAME = 'complaints' THEN
    payload := jsonb_build_object('t', 'complaint', 'id', NEW.id, 'k', 'new');
  ELSIF TG_TABLE_NAME = 'complaint_messages' THEN
    -- Staff messages are not news for staff: the desk that sent one refreshes itself.
    IF NEW.sender = 'staff' THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object(
      't', 'complaint', 'id', NEW.complaint_id, 'k', 'message', 'm', NEW.id);
  ELSIF TG_TABLE_NAME = 'support_messages' THEN
    IF NEW.sender <> 'person' THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object('t', 'support', 'id', NEW.request_id, 'm', NEW.id);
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

CREATE TRIGGER complaints_live AFTER INSERT ON "complaints"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
CREATE TRIGGER complaint_messages_live AFTER INSERT ON "complaint_messages"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
CREATE TRIGGER support_messages_live AFTER INSERT ON "support_messages"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
