-- Nightly replay of bus and streetcar motion (transit.forecast_motion): for each service
-- day, mode and traffic weight, the total absolute error in seconds between the time
-- vehicles took from stop to stop and the time that weight would have predicted.
CREATE TABLE forecast.motion_days (
    service_date date NOT NULL,
    mode text NOT NULL CHECK (mode IN ('bus', 'streetcar')),
    weight real NOT NULL CHECK (weight BETWEEN 0 AND 1),
    steps integer NOT NULL CHECK (steps > 0),
    abs_error double precision NOT NULL,
    within_minute integer NOT NULL,
    with_ratio integer NOT NULL,
    PRIMARY KEY (service_date, mode, weight)
);
