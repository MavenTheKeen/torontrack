{{
    config(
        materialized='incremental',
        unique_key='service_date',
        incremental_strategy='delete+insert',
        on_schema_change='fail',
    )
}}
-- Timetable seconds covered and real seconds taken by buses and streetcars, per completed
-- service day, hour (Toronto time), route and direction, from consecutive stop passages of
-- one vehicle on one pattern. Their ratio is the pace: 1 is on schedule, below 1 slower.
-- The street traffic findings compare it across weather and event evenings. Legs under a
-- minute of timetable, and those taking over four times it (a layover or a detour), are
-- left out, as in ttc_surface_pace. A build handles up to four unprocessed days, so the
-- history fills in over a few hours of scheduled runs.
with day as (
    select service_date, day_type
    from {{ ref('ttc_service_days') }}
    where service_date < ((now() at time zone 'America/Toronto') - interval '4 hours')::date
        -- Days before the first recorded passage would never produce a row.
        and service_date >= (
            select (min(passed_at) at time zone 'America/Toronto')::date
            from {{ source('normalized', 'ttc_surface_passages') }}
        )
    {% if is_incremental() %}
        and service_date > (select coalesce(max(service_date), date '1900-01-01') from {{ this }})
    {% endif %}
    order by service_date
    limit 4
), versions as (
    -- A passage's pattern belongs to the schedule loaded when it was recorded.
    select
        feed_version,
        case when row_number() over (order by loaded_at) = 1 then '-infinity'::timestamptz
             else loaded_at end as valid_from,
        coalesce(lead(loaded_at) over (order by loaded_at), 'infinity'::timestamptz) as valid_to
    from {{ source('normalized', 'ttc_gtfs_versions') }}
), passages as (
    select
        d.service_date,
        d.day_type,
        p.route_id,
        p.direction_id,
        p.pattern_id,
        p.stop_id,
        p.passed_at,
        lag(p.stop_id) over w as previous_stop_id,
        lag(p.passed_at) over w as previous_passed_at,
        lag(p.pattern_id) over w as previous_pattern_id
    from {{ source('normalized', 'ttc_surface_passages') }} p
    inner join day d
        on p.passed_at >= (d.service_date::timestamp + interval '4 hours') at time zone 'America/Toronto'
        and p.passed_at < (d.service_date::timestamp + interval '28 hours') at time zone 'America/Toronto'
    window w as (partition by p.vehicle_id order by p.passed_at)
), legs as (
    select
        p.service_date,
        p.day_type,
        extract(hour from p.passed_at at time zone 'America/Toronto')::int as hour,
        p.route_id,
        p.direction_id,
        extract(epoch from p.passed_at - p.previous_passed_at)::float8 as actual_seconds,
        (b.offset_seconds - a.offset_seconds)::float8 as scheduled_seconds
    from passages p
    inner join versions v on p.passed_at >= v.valid_from and p.passed_at < v.valid_to
    inner join {{ source('normalized', 'ttc_surface_pattern_stops') }} a
        on a.feed_version = v.feed_version and a.pattern_id = p.pattern_id
        and a.stop_id = p.previous_stop_id
    inner join {{ source('normalized', 'ttc_surface_pattern_stops') }} b
        on b.feed_version = v.feed_version and b.pattern_id = p.pattern_id
        and b.stop_id = p.stop_id
    where p.previous_pattern_id = p.pattern_id
)
select
    service_date,
    day_type,
    hour,
    route_id,
    direction_id,
    sum(scheduled_seconds) as scheduled_seconds,
    sum(actual_seconds) as actual_seconds,
    count(*) as legs
from legs
where scheduled_seconds > 60
    and actual_seconds > 0
    and actual_seconds < scheduled_seconds * 4
group by service_date, day_type, hour, route_id, direction_id
