-- Each rapid transit line's track as drawn on the map: the GTFS shape of its most common
-- full trip in direction 0, as [lat, lon] points (transit.ttc.static_gtfs.line_shapes).
-- Keyed by feed version like the other schedule tables.
CREATE TABLE normalized.ttc_line_shapes (
    feed_version text NOT NULL REFERENCES normalized.ttc_gtfs_versions (feed_version),
    route_id text NOT NULL,
    path jsonb NOT NULL,
    PRIMARY KEY (feed_version, route_id)
);
