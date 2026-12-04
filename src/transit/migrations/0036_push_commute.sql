-- Commute check (transit.push): a subscription may name a weekday time, in minutes after
-- midnight Toronto time, at which it hears whether its lines are running worse than usual.
-- Nothing is sent on a morning when they are fine.
ALTER TABLE push.subscriptions
    ADD COLUMN commute_minute smallint CHECK (commute_minute BETWEEN 0 AND 1439),
    ADD COLUMN commute_checked_on date;

CREATE FUNCTION push.commute(p_endpoint text) RETURNS smallint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = push, pg_temp AS $$
    SELECT commute_minute FROM push.subscriptions WHERE endpoint = p_endpoint
$$;

-- Set or clear (null) the commute time of an existing subscription. Returns the time kept,
-- null when there is no such subscription.
CREATE FUNCTION push.set_commute(p_endpoint text, p_minute smallint) RETURNS smallint
LANGUAGE sql SECURITY DEFINER SET search_path = push, pg_temp AS $$
    UPDATE push.subscriptions SET commute_minute = p_minute, commute_checked_on = NULL
    WHERE endpoint = p_endpoint
    RETURNING commute_minute
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA push FROM PUBLIC;
