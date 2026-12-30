create index memories_content_fts on memories using gin (to_tsvector('simple', content));
