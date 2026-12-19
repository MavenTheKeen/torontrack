-- When each subway line last had an unusual-gap notification (transit.push), so a line
-- running outside its learned normal is announced at most once an hour.
CREATE TABLE push.unusual_sent (
    line text PRIMARY KEY,
    sent_at timestamptz NOT NULL
);
