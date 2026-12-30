-- Keep source writes and media permissions in the same SQLite transaction.
ALTER TABLE blog_music_tracks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE blog_music_tracks SET updated_at = created_at;

CREATE TABLE blog_media_refs (
  user_id TEXT NOT NULL,
  media_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  visibility TEXT NOT NULL,
  PRIMARY KEY(user_id, media_id, source_type, source_id)
) WITHOUT ROWID;
CREATE INDEX blog_refs_by_source ON blog_media_refs(user_id, source_type, source_id);

CREATE VIEW blog_track_refs (user_id, media_id, source_type, source_id, visibility) AS
SELECT s.user_id, s.audio_media_id, 'track', s.id, 'public' FROM blog_music_tracks s WHERE s.audio_media_id IS NOT NULL
UNION ALL
SELECT s.user_id, s.cover_media_id, 'track', s.id, 'public' FROM blog_music_tracks s WHERE s.cover_media_id IS NOT NULL;
INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_track_refs;

CREATE TRIGGER blog_track_refs_insert AFTER INSERT ON blog_music_tracks BEGIN
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_track_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_track_refs_update AFTER UPDATE ON blog_music_tracks BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'track' AND source_id = OLD.id;
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_track_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_track_refs_delete AFTER DELETE ON blog_music_tracks BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'track' AND source_id = OLD.id;
END;

CREATE VIEW blog_post_refs (user_id, media_id, source_type, source_id, visibility) AS
SELECT s.user_id, s.cover_media_id, 'post', s.id, s.visibility FROM blog_posts s WHERE s.cover_media_id IS NOT NULL
UNION ALL
SELECT s.user_id, m.id, 'post', s.id, s.visibility FROM blog_posts s
  JOIN blog_media m ON m.user_id = s.user_id
  WHERE instr(s.content, '/api/blog/media/' || m.id) > 0
     OR instr(s.cover_url, '/api/blog/media/' || m.id) > 0
     OR instr(s.images_json, '/api/blog/media/' || m.id) > 0
     OR instr(s.link_card_json, '/api/blog/media/' || m.id) > 0
     OR instr(s.metadata_json, '/api/blog/media/' || m.id) > 0
UNION ALL
SELECT s.user_id, j.value, 'post', s.id, s.visibility FROM blog_posts s,
  json_tree(CASE WHEN json_valid(s.images_json) THEN s.images_json ELSE '[]' END) j
  WHERE j.key IN ('mediaId','audioMediaId','coverMediaId','liveVideoMediaId') AND j.type = 'text'
UNION ALL
SELECT s.user_id, j.value, 'post', s.id, s.visibility FROM blog_posts s,
  json_tree(CASE WHEN json_valid(s.metadata_json) THEN s.metadata_json ELSE '[]' END) j
  WHERE j.key IN ('mediaId','audioMediaId','coverMediaId','liveVideoMediaId') AND j.type = 'text';
INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_post_refs;

CREATE TRIGGER blog_post_refs_insert AFTER INSERT ON blog_posts BEGIN
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_post_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_post_refs_update AFTER UPDATE OF user_id, id, visibility, cover_media_id, cover_url, content, images_json, metadata_json, link_card_json ON blog_posts BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'post' AND source_id = OLD.id;
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_post_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_post_refs_delete AFTER DELETE ON blog_posts BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'post' AND source_id = OLD.id;
END;

CREATE VIEW blog_page_refs (user_id, media_id, source_type, source_id, visibility) AS
SELECT s.user_id, s.cover_media_id, 'page', s.slug, 'public' FROM blog_pages s WHERE s.cover_media_id IS NOT NULL
UNION ALL
SELECT s.user_id, m.id, 'page', s.slug, 'public' FROM blog_pages s
  JOIN blog_media m ON m.user_id = s.user_id
  WHERE instr(s.content, '/api/blog/media/' || m.id) > 0;
INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_page_refs;

CREATE TRIGGER blog_page_refs_insert AFTER INSERT ON blog_pages BEGIN
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_page_refs WHERE user_id = NEW.user_id AND source_id = NEW.slug;
END;

CREATE TRIGGER blog_page_refs_update AFTER UPDATE ON blog_pages BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'page' AND source_id = OLD.slug;
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_page_refs WHERE user_id = NEW.user_id AND source_id = NEW.slug;
END;

CREATE TRIGGER blog_page_refs_delete AFTER DELETE ON blog_pages BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'page' AND source_id = OLD.slug;
END;

CREATE VIEW blog_catalog_refs (user_id, media_id, source_type, source_id, visibility) AS
SELECT s.user_id, s.image_media_id, 'catalog', s.id, 'public' FROM blog_catalog_items s WHERE s.image_media_id IS NOT NULL
UNION ALL
SELECT s.user_id, m.id, 'catalog', s.id, 'public' FROM blog_catalog_items s
  JOIN blog_media m ON m.user_id = s.user_id
  WHERE instr(s.image_url, '/api/blog/media/' || m.id) > 0;
INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_catalog_refs;

CREATE TRIGGER blog_catalog_refs_insert AFTER INSERT ON blog_catalog_items BEGIN
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_catalog_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_catalog_refs_update AFTER UPDATE ON blog_catalog_items BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'catalog' AND source_id = OLD.id;
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_catalog_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_catalog_refs_delete AFTER DELETE ON blog_catalog_items BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'catalog' AND source_id = OLD.id;
END;

CREATE VIEW blog_friend_refs (user_id, media_id, source_type, source_id, visibility) AS
SELECT s.user_id, s.avatar_media_id, 'friend', s.id, 'public' FROM blog_friends s WHERE s.avatar_media_id IS NOT NULL
UNION ALL
SELECT s.user_id, m.id, 'friend', s.id, 'public' FROM blog_friends s
  JOIN blog_media m ON m.user_id = s.user_id
  WHERE instr(s.avatar_url, '/api/blog/media/' || m.id) > 0;
INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_friend_refs;

CREATE TRIGGER blog_friend_refs_insert AFTER INSERT ON blog_friends BEGIN
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_friend_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_friend_refs_update AFTER UPDATE ON blog_friends BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'friend' AND source_id = OLD.id;
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_friend_refs WHERE user_id = NEW.user_id AND source_id = NEW.id;
END;

CREATE TRIGGER blog_friend_refs_delete AFTER DELETE ON blog_friends BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'friend' AND source_id = OLD.id;
END;

CREATE VIEW blog_settings_refs (user_id, media_id, source_type, source_id, visibility) AS
SELECT s.user_id, s.avatar_media_id, 'settings', s.user_id, 'public' FROM blog_settings s WHERE s.avatar_media_id IS NOT NULL
UNION ALL
SELECT s.user_id, s.cover_media_id, 'settings', s.user_id, 'public' FROM blog_settings s WHERE s.cover_media_id IS NOT NULL;
INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_settings_refs;

CREATE TRIGGER blog_settings_refs_insert AFTER INSERT ON blog_settings BEGIN
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_settings_refs WHERE user_id = NEW.user_id AND source_id = NEW.user_id;
END;

CREATE TRIGGER blog_settings_refs_update AFTER UPDATE ON blog_settings BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'settings' AND source_id = OLD.user_id;
  INSERT OR IGNORE INTO blog_media_refs SELECT * FROM blog_settings_refs WHERE user_id = NEW.user_id AND source_id = NEW.user_id;
END;

CREATE TRIGGER blog_settings_refs_delete AFTER DELETE ON blog_settings BEGIN
  DELETE FROM blog_media_refs WHERE user_id = OLD.user_id AND source_type = 'settings' AND source_id = OLD.user_id;
END;
