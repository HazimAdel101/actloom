ALTER TABLE activity ADD COLUMN group_id TEXT;
CREATE INDEX activity_groups ON activity(user_id,group_id,seq) WHERE group_id IS NOT NULL;
