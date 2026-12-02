-- Thumbnails only served the retired community directory; the cleanup cron deletes the queued blobs.
INSERT INTO sharing_blob_cleanup (pathname, store)
SELECT thumbnail_path, 'private' FROM map_shares WHERE thumbnail_path IS NOT NULL
ON CONFLICT DO NOTHING;
ALTER TABLE map_shares DROP COLUMN thumbnail_path;
