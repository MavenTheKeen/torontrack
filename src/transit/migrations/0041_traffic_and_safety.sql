-- Street traffic and road safety: bus and streetcar speeds by stop-to-stop segment
-- (transit.traffic), traffic cameras (transit.cameras), collisions where someone was
-- killed or seriously injured (transit.collisions), neighbourhood crime rates
-- (transit.safety), Toronto Fire Services active incidents (transit.fire) with the street
-- intersections that place them, and Ontario 511 road events (transit.ontario511).

-- Distance and time that buses and streetcars covered on each segment between two
-- consecutive stops, in 15-minute bins. Kept for two days: the live map reads the last
-- half hour, and completed bins are added to the usual speeds and the area history.
CREATE TABLE normalized.ttc_segment_speeds (
    bin_start timestamptz NOT NULL,
    from_stop text NOT NULL,
    to_stop text NOT NULL,
    metres real NOT NULL CHECK (metres >= 0),
    seconds real NOT NULL CHECK (seconds > 0),
    steps integer NOT NULL CHECK (steps > 0),
    PRIMARY KEY (bin_start, from_stop, to_stop)
);

-- Running totals by segment, day type and hour in Toronto: the usual speed to compare with.
CREATE TABLE normalized.ttc_segment_speed_usual (
    from_stop text NOT NULL,
    to_stop text NOT NULL,
    day_type text NOT NULL CHECK (day_type IN ('weekday', 'saturday', 'sunday')),
    hour smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
    metres double precision NOT NULL,
    seconds double precision NOT NULL,
    steps bigint NOT NULL,
    PRIMARY KEY (from_stop, to_stop, day_type, hour)
);

-- Hourly totals by area (cells of 0.01 degrees, about 1 km), kept for good.
CREATE TABLE normalized.ttc_area_speeds (
    hour_start timestamptz NOT NULL,
    cell text NOT NULL,
    metres double precision NOT NULL,
    seconds double precision NOT NULL,
    steps integer NOT NULL,
    PRIMARY KEY (hour_start, cell)
);

-- Bins before this time have been added to the usual speeds and the area history.
CREATE TABLE ops.ttc_speed_rollup (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    rolled_until timestamptz NOT NULL
);

-- City traffic cameras, replaced on each load. Images are fetched through the site.
CREATE TABLE normalized.traffic_cameras (
    camera_id integer PRIMARY KEY,
    main_road text NOT NULL,
    cross_road text,
    image_url text NOT NULL,
    lon double precision NOT NULL,
    lat double precision NOT NULL
);

-- One row per collision (the source lists each person involved); no personal details.
CREATE TABLE normalized.ksi_collisions (
    collision_id text PRIMARY KEY,
    occurred_at timestamp NOT NULL,  -- Toronto local time, as published.
    street1 text,
    street2 text,
    fatal boolean NOT NULL,
    pedestrian boolean NOT NULL,
    cyclist boolean NOT NULL,
    motorcyclist boolean NOT NULL,
    road_surface text,
    light text,
    neighbourhood text,
    lon double precision NOT NULL,
    lat double precision NOT NULL
);

-- Reported incidents per neighbourhood and year, with the population the rates use.
CREATE TABLE normalized.neighbourhood_crime (
    hood_id integer NOT NULL,
    year smallint NOT NULL,
    kind text NOT NULL,
    incidents integer,
    rate double precision,  -- Per 100,000 residents.
    PRIMARY KEY (hood_id, year, kind)
);

CREATE TABLE normalized.neighbourhoods (
    hood_id integer PRIMARY KEY,
    name text NOT NULL,
    population integer,
    geometry jsonb NOT NULL
);

-- Street intersections from the City's centreline, by pairs of street names (upper case),
-- to place fire incidents, which give only street names.
CREATE TABLE normalized.street_intersections (
    street_a text NOT NULL,
    street_b text NOT NULL,
    lon double precision NOT NULL,
    lat double precision NOT NULL,
    PRIMARY KEY (street_a, street_b)
);

-- Active Toronto Fire Services incidents, replaced on each load; medical calls are not
-- kept. Shown on the site only, not in the open data files.
CREATE TABLE normalized.fire_incidents (
    event_num text PRIMARY KEY,
    event_type text NOT NULL,
    dispatched_at timestamp NOT NULL,  -- Toronto local time.
    alarm_level smallint,
    street text,
    cross_streets text,
    units integer NOT NULL,
    lon double precision,
    lat double precision
);

-- Ontario 511 events in and around Toronto, replaced on each load.
CREATE TABLE normalized.road_events_511 (
    event_id text PRIMARY KEY,
    kind text NOT NULL,
    road text,
    description text,
    severity text,
    lanes text,
    starts_at timestamptz,
    updated_at timestamptz,
    lon double precision NOT NULL,
    lat double precision NOT NULL
);

CREATE TABLE ops.traffic_safety_refreshes (
    refresh_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source text NOT NULL,
    started_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('loaded', 'failed', 'skipped')),
    rows integer,
    error text
);
CREATE INDEX traffic_safety_refreshes_source ON ops.traffic_safety_refreshes (source, started_at);
