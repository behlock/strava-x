-- Pre-rendered light SVG for /api/maps/:slug?view=thumbnail; NULL falls back to rendering the snapshot.
ALTER TABLE map_shares ADD COLUMN thumbnail_path TEXT;
