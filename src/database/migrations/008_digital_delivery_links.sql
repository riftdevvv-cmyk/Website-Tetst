ALTER TABLE digital_files ADD COLUMN source_type TEXT NOT NULL DEFAULT 'file';
ALTER TABLE digital_files ADD COLUMN download_url TEXT;

UPDATE digital_files
SET source_type = 'file'
WHERE source_type IS NULL;
