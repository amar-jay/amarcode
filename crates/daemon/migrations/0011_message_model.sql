-- The model that wrote each assistant message, as the agent named it then.
ALTER TABLE messages ADD COLUMN model TEXT;
