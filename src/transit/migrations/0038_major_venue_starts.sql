-- When a major venue (arena or stadium) had a timed event: the venue and start only. The
-- Ticketmaster terms allow caching event content only while it serves the listing, so no
-- name, link or other content is kept here; the fact that a venue had an event at a time
-- is what the crowd finding (transit.findings.event_crowds) compares service against.
CREATE TABLE normalized.major_venue_starts (
    venue text NOT NULL,
    starts_at timestamptz NOT NULL,
    PRIMARY KEY (venue, starts_at)
);

INSERT INTO normalized.major_venue_starts (venue, starts_at)
SELECT DISTINCT v.venue, e.starts_at
FROM normalized.ticketed_events e
JOIN (VALUES ('scotiabank arena'), ('rogers centre'), ('bmo field'), ('budweiser stage'),
             ('coca-cola coliseum')) AS v (venue)
  ON lower(e.venue) LIKE '%' || v.venue || '%'
WHERE NOT e.time_tbd AND e.starts_at IS NOT NULL AND e.status <> 'cancelled'
ON CONFLICT DO NOTHING;
