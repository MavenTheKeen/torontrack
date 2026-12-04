-- Page views by Toronto day and page name, nothing else: no address, no cookie, no
-- visitor, no time of day. The site's read-only login adds to it only through the
-- function below, which accepts nothing but a short lowercase page name.
CREATE TABLE ops.page_views (
    day date NOT NULL,
    page text NOT NULL CHECK (page ~ '^[a-z]{1,20}$'),
    views integer NOT NULL DEFAULT 0,
    PRIMARY KEY (day, page)
);

CREATE FUNCTION ops.count_page_view(p_page text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops, pg_temp AS $$
BEGIN
    IF p_page IS NULL OR p_page !~ '^[a-z]{1,20}$' THEN
        RETURN false;
    END IF;
    INSERT INTO ops.page_views (day, page, views)
    VALUES ((now() AT TIME ZONE 'America/Toronto')::date, p_page, 1)
    ON CONFLICT (day, page) DO UPDATE SET views = page_views.views + 1;
    RETURN true;
END
$$;

REVOKE ALL ON FUNCTION ops.count_page_view(text) FROM PUBLIC;
