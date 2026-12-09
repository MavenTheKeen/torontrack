-- What normal subway service looks like (transit.normal_service): percentiles of the
-- measured gaps between trains over the last 28 service days, by line, direction, day type
-- and service hour (hours since the service day's midnight, past 23 after midnight).
-- Rebuilt each night.
CREATE TABLE forecast.normal_headways (
    route_id text NOT NULL,
    direction_id smallint NOT NULL,
    day_type text NOT NULL CHECK (day_type IN ('weekday', 'saturday', 'sunday')),
    hour smallint NOT NULL,
    samples integer NOT NULL CHECK (samples > 0),
    p50 real NOT NULL,
    p90 real NOT NULL,
    p98 real NOT NULL,
    first_day date NOT NULL,
    last_day date NOT NULL,
    PRIMARY KEY (route_id, direction_id, day_type, hour)
);
