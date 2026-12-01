-- Typical Bike Share availability at each dock by hour of the day, on weekdays and on
-- weekends, from the last eight weeks of collections (transit.bike_forecast). Rebuilt
-- whole once a day.
CREATE TABLE normalized.bike_dock_hours (
    station_id text NOT NULL,
    weekend boolean NOT NULL,
    hour smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
    samples integer NOT NULL,
    bikes_low smallint NOT NULL,
    bikes_median smallint NOT NULL,
    bikes_high smallint NOT NULL,
    empty_share real NOT NULL,
    full_share real NOT NULL,
    PRIMARY KEY (station_id, weekend, hour)
);

CREATE TABLE ops.bike_forecast_refreshes (
    refresh_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    finished_at timestamptz NOT NULL,
    since timestamptz NOT NULL,
    docks integer NOT NULL,
    hours integer NOT NULL
);
