-- Remember who has already been reminded.
--
-- One nullable column. Every existing guest gets NULL, which reads as
-- "not reminded yet" - which is true, because the feature does not
-- exist until this deploy. Nothing existing is read, written or moved,
-- so this is safe to apply with the event on the 22nd already loaded.
--
-- Deliberately separate from the invitation's own tracking. A reminder
-- must never overwrite waStatus or waMessageId, because the host needs
-- to keep seeing which invitations were delivered and read. The
-- reminder is a second message with its own, much simpler question:
-- has this guest had one yet, yes or no.

ALTER TABLE "Guest" ADD COLUMN IF NOT EXISTS "waRemindedAt" TIMESTAMP(3);
