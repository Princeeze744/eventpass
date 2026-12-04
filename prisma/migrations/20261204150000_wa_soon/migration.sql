-- Remember who has had the "the event is close" reminder.
--
-- Separate from waRemindedAt on purpose. The two reminders go to
-- different people for different reasons, and a guest can legitimately
-- need both: chased in week one because they had not replied, then
-- told in week three that the event is nearly here. One shared column
-- would have let the first send silently cancel the second.
--
-- Nullable and additive, so every existing guest reads as "not sent
-- yet" - which is true - and nothing already in the database is read,
-- written or moved.

ALTER TABLE "Guest" ADD COLUMN IF NOT EXISTS "waSoonAt" TIMESTAMP(3);
