-- Torontrack's own bus and streetcar arrival times (transit.forecast_surface).

-- What TTC predicted for a vehicle at a stop when it was first 10, 5 and 2 minutes away.
-- Paired with measured stop passages each night and then summarised, so it is kept only a
-- few days (store.apply_retention).
CREATE TABLE normalized.ttc_surface_countdowns (
    vehicle_id text NOT NULL,
    stop_id text NOT NULL,
    route_id text NOT NULL,
    lead smallint NOT NULL CHECK (lead IN (2, 5, 10)),
    said timestamptz NOT NULL
);
CREATE INDEX ttc_surface_countdowns_visit
    ON normalized.ttc_surface_countdowns (vehicle_id, stop_id, lead, said);
CREATE INDEX ttc_surface_countdowns_said ON normalized.ttc_surface_countdowns (said);

-- Countdown errors (seconds the vehicle passed the stop after TTC's predicted time) for one
-- service day, as a histogram: counts[i] is the number of errors in
-- [-600 + 15 * (i - 1), -600 + 15 * i) seconds (PostgreSQL arrays start at 1).
CREATE TABLE forecast.surface_error_days (
    service_date date NOT NULL,
    route_id text NOT NULL,
    direction_id smallint NOT NULL,
    day_type text NOT NULL CHECK (day_type IN ('weekday', 'weekend')),
    band text NOT NULL,
    lead smallint NOT NULL CHECK (lead IN (2, 5, 10)),
    samples integer NOT NULL CHECK (samples > 0),
    counts integer[] NOT NULL,
    PRIMARY KEY (service_date, route_id, direction_id, band, lead)
);

-- As forecast.subway_corrections, without the stop level.
CREATE TABLE forecast.surface_corrections (
    model_id bigint NOT NULL REFERENCES forecast.models ON DELETE CASCADE,
    route_id text,
    direction_id smallint,
    day_type text CHECK (day_type IN ('weekday', 'weekend')),
    band text,
    lead smallint NOT NULL CHECK (lead IN (2, 5, 10)),
    samples integer NOT NULL CHECK (samples > 0),
    q10 real NOT NULL,
    q50 real NOT NULL,
    q90 real NOT NULL
);
CREATE INDEX surface_corrections_model ON forecast.surface_corrections (model_id);
