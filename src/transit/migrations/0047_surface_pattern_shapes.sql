-- The streets each bus and streetcar pattern runs along (transit.ttc.surface_shapes):
-- [lat, lon, position] points, position being the fractional stop index along the
-- pattern. Patterns whose stops do not fit their GTFS shape have no row and keep straight
-- lines between stops.
CREATE TABLE normalized.ttc_surface_pattern_shapes (
    feed_version text NOT NULL,
    pattern_id integer NOT NULL,
    path jsonb NOT NULL,
    PRIMARY KEY (feed_version, pattern_id),
    FOREIGN KEY (feed_version, pattern_id)
        REFERENCES normalized.ttc_surface_patterns (feed_version, pattern_id) ON DELETE CASCADE
);
