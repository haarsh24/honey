-- One row per IST day for the daily rhythm: the top 3, how many got done, mood (1-5), focus minutes, sleep word.
CREATE TABLE IF NOT EXISTS daily_log (
  day       TEXT PRIMARY KEY,
  top3      TEXT NOT NULL DEFAULT '[]',
  done_n    INTEGER NOT NULL DEFAULT 0,
  total_n   INTEGER NOT NULL DEFAULT 0,
  mood      INTEGER,
  focus_min INTEGER NOT NULL DEFAULT 0,
  sleep     TEXT
);
