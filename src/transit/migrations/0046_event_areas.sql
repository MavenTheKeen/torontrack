-- The town or city of a Ticketmaster venue, as Ticketmaster names it (for example Markham
-- or Richmond Hill), so the Events page can show one area. Filled by the next refresh.
ALTER TABLE normalized.ticketed_events ADD COLUMN city text;
