ALTER TABLE bansir.meta_greetings
 ADD COLUMN IF NOT EXISTS bot_excluded_phones text[] NOT NULL DEFAULT '{}';
