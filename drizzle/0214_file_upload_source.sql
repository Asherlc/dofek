ALTER TABLE fitness.file_upload
ADD COLUMN source_provider_id text;
--> statement-breakpoint
ALTER TABLE fitness.file_upload
ADD CONSTRAINT file_upload_source_provider_id_fkey
FOREIGN KEY (source_provider_id)
REFERENCES fitness.provider (id)
NOT VALID;
--> statement-breakpoint
ALTER TABLE fitness.file_upload
VALIDATE CONSTRAINT file_upload_source_provider_id_fkey;
