-- Torontrack's own subway arrival times (transit.forecast): each nightly model, the
-- corrections it learned from past countdown errors, and a daily out-of-sample record of
-- how TTC's countdown and the live correction did.
CREATE SCHEMA IF NOT EXISTS forecast;

-- One row per trained model. A model is promoted to live only if it beat both TTC's
-- countdown and the live model on a day it did not see; otherwise it is kept as rejected,
-- with its scores, so the history of what was tried stays visible.
CREATE TABLE forecast.models (
    model_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL,
    method text NOT NULL,
    trained_at timestamptz NOT NULL DEFAULT now(),
    train_from date NOT NULL,
    train_to date NOT NULL,
    test_date date NOT NULL,
    samples integer NOT NULL CHECK (samples >= 0),
    params jsonb NOT NULL,
    metrics jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('live', 'retired', 'rejected')),
    reason text NOT NULL,
    promoted_at timestamptz,
    retired_at timestamptz,
    CHECK (train_to < test_date)
);
CREATE UNIQUE INDEX models_one_live ON forecast.models (kind) WHERE status = 'live';

-- Percentiles of the countdown error (seconds the train arrived after the countdown said)
-- per group. Columns a level groups away are NULL: (lead) for all lines, then line and
-- direction, then time of day, then platform. Rows of models that are not live are
-- deleted after a week; the model row and its scores stay.
CREATE TABLE forecast.subway_corrections (
    model_id bigint NOT NULL REFERENCES forecast.models ON DELETE CASCADE,
    route_id text,
    direction_id smallint,
    stop_id text,
    day_type text CHECK (day_type IN ('weekday', 'weekend')),
    band text,
    lead smallint NOT NULL CHECK (lead IN (2, 5, 10)),
    samples integer NOT NULL CHECK (samples > 0),
    q10 real NOT NULL,
    q50 real NOT NULL,
    q90 real NOT NULL
);
CREATE INDEX subway_corrections_model ON forecast.subway_corrections (model_id);

-- How each day went, scored the next night: TTC's countdown against the arrival, and the
-- live correction (NULL before the first model went live). route_id 'all' and lead 0 are
-- the totals.
CREATE TABLE forecast.daily_scores (
    service_date date NOT NULL,
    kind text NOT NULL,
    route_id text NOT NULL,
    lead smallint NOT NULL,
    model_id bigint REFERENCES forecast.models ON DELETE SET NULL,
    samples integer NOT NULL CHECK (samples > 0),
    ttc_mae real NOT NULL,
    ttc_within_minute real NOT NULL,
    mae real,
    within_minute real,
    coverage real,
    width real,
    PRIMARY KEY (service_date, kind, route_id, lead)
);
