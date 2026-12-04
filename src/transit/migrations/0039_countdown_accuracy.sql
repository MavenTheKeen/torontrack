-- What TTC's countdown said 10, 5 and 2 minutes before each arrival: the prediction from
-- the first snapshot in which the train was 9 to 10, 4 to 5 or 1 to 2 minutes away. The
-- final predicted_arrival of a visit that passed is its arrival, so the difference is how
-- far off the countdown was (transit.findings.countdown_accuracy). Nullable columns
-- without a default, so adding them does not rewrite the table.
ALTER TABLE normalized.ttc_train_stop_events
    ADD COLUMN IF NOT EXISTS countdown_10 timestamptz,
    ADD COLUMN IF NOT EXISTS countdown_5 timestamptz,
    ADD COLUMN IF NOT EXISTS countdown_2 timestamptz;
