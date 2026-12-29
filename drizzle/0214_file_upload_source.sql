ALTER TABLE fitness.file_upload ADD COLUMN source_provider_id text REFERENCES fitness.provider(id);
