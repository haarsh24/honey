-- Real bedtime and wake time for each day (HH:MM, IST) for the Sleep Reset.
ALTER TABLE daily_log ADD COLUMN bed TEXT;
ALTER TABLE daily_log ADD COLUMN woke TEXT;
