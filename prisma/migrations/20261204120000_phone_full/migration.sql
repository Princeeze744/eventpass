-- Store the full international number beside the matching key.
--
-- Additive only. Nothing is dropped, nothing is renamed, no existing
-- value is touched, and every existing row gets NULL - which the send
-- route reads as "fall back to phone", exactly what it does today.
-- So this can be applied to the live database with the event on the
-- 22nd already loaded, and nothing changes until a list is re-imported.

ALTER TABLE "Guest" ADD COLUMN IF NOT EXISTS "phoneFull" TEXT;
