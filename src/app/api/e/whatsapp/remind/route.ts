import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { canManageEvent } from "@/lib/eventAccess";
import { rateLimit, callerIp, tooMany, LIMITS } from "@/lib/rateLimit";
import {
  sendTemplate,
  normalizePhone,
  whatsappConfigured,
  FatalWhatsAppError,
  sleep,
} from "@/lib/whatsapp";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/* ------------------------------------------------------------------
   Two reminders, one route.

   CHASE - "you never answered". Goes to guests who received the
   invitation and said nothing. Stops the moment they reply.

   SOON  - "the event is close". Goes a few days out to everyone who
   is still coming, including the ones who confirmed weeks ago. Chase
   deliberately skips those people; this one is for them.

   Both reuse the approved invitation template, so neither needs
   anything submitting to Meta.

   The wording of an approved template cannot be changed - but the
   VALUES slotted into it are ours, and need no approval. So the SOON
   send passes the event title as "Harrison & Mirian's Wedding - 3
   days to go" instead of just the title, and the message reads as a
   reminder rather than a repeated invitation. That one substitution
   is the whole trick, and it is why no template submission is needed.

   If a dedicated template is ever approved, set
   WHATSAPP_SOON_TEMPLATE_NAME (or WHATSAPP_REMINDER_TEMPLATE_NAME for
   the chase) in Vercel and that is used instead. No code change.
------------------------------------------------------------------ */

const TEMPLATE_CHASE =
  process.env.WHATSAPP_REMINDER_TEMPLATE_NAME ||
  process.env.WHATSAPP_TEMPLATE_NAME ||
  "event_invite";

const TEMPLATE_SOON =
  process.env.WHATSAPP_SOON_TEMPLATE_NAME ||
  process.env.WHATSAPP_TEMPLATE_NAME ||
  "event_invite";

const LANG = process.env.WHATSAPP_TEMPLATE_LANG || "en";
const SITE = process.env.NEXT_PUBLIC_SITE_URL || "https://storyboxnigeria.com";

const DAILY_CAP = 250;
const BATCH = 20;

type Mode = "chase" | "soon";

const asMode = (v: unknown): Mode => (String(v || "chase") === "soon" ? "soon" : "chase");

/* Crew are never reminded about attending - they are working. */
const GUESTS_ONLY = { isVendor: false };

/* Received their invitation, said nothing. rsvpAnswer is a
   non-nullable String holding "" until they answer, so notIn is the
   correct test - and the durable one, since anything that is not a
   definite yes or no counts as unanswered. */
const CHASE_WHERE = {
  deletedAt: null,
  isVendor: false,
  waStatus: { in: ["sent", "delivered", "read"] },
  waRemindedAt: null,
  rsvpAnswer: { notIn: ["yes", "no"] },
};

/* Still coming. Everyone who has not said no and has not been removed
   or declined by the host - which includes the guests who confirmed
   long ago and are exactly who this message is for.

   Deliberately NOT filtered on waStatus: a guest whose invitation
   failed to deliver should still be told the event is close, and this
   gives them their card. */
const SOON_WHERE = {
  deletedAt: null,
  isVendor: false,
  waSoonAt: null,
  status: { not: "declined" },
  rsvpAnswer: { not: "no" },
};

const whereFor = (mode: Mode) => (mode === "soon" ? SOON_WHERE : CHASE_WHERE);

type Row = {
  id: string;
  name: string;
  phone: string | null;
  phoneFull: string | null;
  passId: string;
};

/* phoneFull first, phone second - see the comment in the send route.
   For a Nigerian guest both work; for anyone else only the first
   reaches the right person. */
const dial = (g: { phoneFull?: string | null; phone?: string | null }) =>
  (g.phoneFull || g.phone || "").trim();

/* ------------------------------------------------------------------
   "3 days to go".

   Counted in Lagos time rather than UTC. The server runs on UTC and
   Nigeria is an hour ahead, so between 11pm and midnight local the
   UTC date is still yesterday - and a reminder that says "2 days to
   go" on the day before the event is the kind of mistake a guest
   remembers.
------------------------------------------------------------------ */
function countdown(iso: string | null | undefined): string {
  if (!iso) return "";
  const target = new Date(String(iso));
  if (isNaN(target.getTime())) return "";

  const lagosNow = new Date(Date.now() + 60 * 60 * 1000);

  const a = Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate());
  const b = Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate());
  const days = Math.round((a - b) / 86400000);

  if (days < 0) return "";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return `${days} days to go`;
}

/* Everything billable in the last rolling 24 hours - invitations,
   chases and event-soon reminders together, because Meta's cap does
   not care which of ours is which. Counting only one of them would
   let three full runs quietly sail past the limit, and the messages
   past the cap simply fail. */
async function billedLast24h(eventId: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [invites, chased, soon] = await Promise.all([
    prisma.guest.count({
      where: {
        eventId,
        deletedAt: null,
        ...GUESTS_ONLY,
        waSentAt: { gte: since },
        waStatus: { in: ["sent", "delivered", "read"] },
      },
    }),
    prisma.guest.count({
      where: { eventId, deletedAt: null, ...GUESTS_ONLY, waRemindedAt: { gte: since } },
    }),
    prisma.guest.count({
      where: { eventId, deletedAt: null, ...GUESTS_ONLY, waSoonAt: { gte: since } },
    }),
  ]);
  return invites + chased + soon;
}

export async function POST(req: Request) {
  const ip = callerIp(req);
  const gate = await rateLimit(`waremind:${ip}`, LIMITS.write.limit, LIMITS.write.window);
  if (!gate.ok) return tooMany(gate.retryAfter);

  let body: { slug?: string; key?: string; dryRun?: boolean; mode?: string } = {};
  try {
    body = await req.json();
  } catch {
    /* empty body is fine */
  }

  const mode = asMode(body.mode);
  const slug = String(body.slug || "").trim();
  const key = String(body.key || "");
  if (!slug) return NextResponse.json({ error: "Missing event" }, { status: 400 });

  const event = await prisma.event.findFirst({ where: { slug, deletedAt: null } });
  if (!event) return NextResponse.json({ error: "Event not found" }, { status: 404 });

  if (!(await canManageEvent(event, key))) {
    const guess = await rateLimit(`waremind-auth:${ip}`, LIMITS.auth.limit, LIMITS.auth.window);
    if (!guess.ok) return tooMany(guess.retryAfter);
    return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  }

  if (!whatsappConfigured()) {
    return NextResponse.json(
      { error: "WhatsApp is not connected yet. Add the token and phone ID first." },
      { status: 400 }
    );
  }

  const candidates = (await prisma.guest.findMany({
    where: { eventId: event.id, ...whereFor(mode) },
    select: { id: true, name: true, phone: true, phoneFull: true, passId: true },
    orderBy: { createdAt: "asc" },
  })) as Row[];

  /* a guest with no usable number cannot be reminded, and must not be
     counted as though they could be */
  const reachable = candidates.filter((g) => normalizePhone(dial(g)));

  const sentLast24h = await billedLast24h(event.id);
  const headroom = Math.max(0, DAILY_CAP - sentLast24h);

  const stampField = mode === "soon" ? "waSoonAt" : "waRemindedAt";
  const alreadyDone = await prisma.guest.count({
    where: {
      eventId: event.id,
      deletedAt: null,
      ...GUESTS_ONLY,
      [stampField]: { not: null },
    },
  });

  const phrase = countdown(event.eventDateISO);

  /* The one substitution that turns an invitation into a reminder. */
  const titleParam =
    mode === "soon" && phrase ? `${event.title} - ${phrase}` : event.title;

  const template = mode === "soon" ? TEMPLATE_SOON : TEMPLATE_CHASE;

  if (body.dryRun) {
    return NextResponse.json({
      dryRun: true,
      mode,
      awaiting: reachable.length,
      noPhone: candidates.length - reachable.length,
      alreadyDone,
      sentLast24h,
      headroom,
      willSend: Math.min(reachable.length, headroom),
      template,
      phrase,
      titlePreview: titleParam,
      names: reachable.slice(0, 15).map((g) => g.name),
    });
  }

  if (!reachable.length) {
    return NextResponse.json({
      sent: 0, failed: 0, remaining: 0, done: true, mode, alreadyDone,
      message:
        mode === "soon"
          ? "Everyone who is still coming has already had this reminder."
          : "Everyone who has not answered has already had a reminder.",
    });
  }

  if (headroom === 0) {
    return NextResponse.json({
      sent: 0, failed: 0, remaining: reachable.length, capReached: true, mode, sentLast24h,
      message: "Daily limit of 250 reached. The rest can go out once 24 hours have passed.",
    });
  }

  const slice = reachable.slice(0, Math.min(BATCH, headroom));

  let sent = 0;
  let failed = 0;
  const errors: { name: string; phone: string; error: string }[] = [];
  let fatal: string | null = null;

  for (const g of slice) {
    const cardUrl = `${SITE}/e/${encodeURIComponent(event.slug)}/card/${encodeURIComponent(g.passId)}`;

    try {
      const r = await sendTemplate({
        to: dial(g),
        template,
        lang: LANG,
        imageUrl: cardUrl,
        bodyParams: [g.name, titleParam, event.eventDate, event.eventTime, event.venue],
      });

      if (r.ok) {
        sent++;
        /* only this mode's own stamp. waStatus and waMessageId belong
           to the invitation and the host still needs to see whether
           that was delivered and read, and the two reminders must not
           block each other - a guest can need both. */
        await prisma.guest.update({
          where: { id: g.id },
          data: { [stampField]: new Date() },
        });
      } else {
        failed++;
        errors.push({ name: g.name, phone: r.to, error: r.error });
        /* no stamp on failure, so this guest is picked up again next
           time rather than silently dropped forever */
      }
    } catch (e) {
      if (e instanceof FatalWhatsAppError) {
        fatal = e.message;
        break;
      }
      failed++;
      errors.push({
        name: g.name,
        phone: dial(g),
        error: e instanceof Error ? e.message : "Unknown error",
      });
    }

    await sleep(120);
  }

  const remaining = reachable.length - sent;

  return NextResponse.json({
    mode,
    sent,
    failed,
    remaining,
    done: remaining === 0,
    alreadyDone: alreadyDone + sent,
    sentLast24h: sentLast24h + sent,
    headroom: Math.max(0, headroom - sent),
    errors: errors.slice(0, 10),
    fatal,
  });
}

/* status read for the panel - both modes in one call */
export async function GET(req: Request) {
  const ip = callerIp(req);
  const gate = await rateLimit(`waremind-get:${ip}`, LIMITS.read.limit, LIMITS.read.window);
  if (!gate.ok) return tooMany(gate.retryAfter);

  const url = new URL(req.url);
  const slug = String(url.searchParams.get("slug") || "").trim();
  const key = String(url.searchParams.get("key") || "");
  if (!slug) return NextResponse.json({ error: "Missing event" }, { status: 400 });

  const event = await prisma.event.findFirst({ where: { slug, deletedAt: null } });
  if (!event) return NextResponse.json({ error: "Event not found" }, { status: 404 });
  if (!(await canManageEvent(event, key))) {
    const guess = await rateLimit(`waremind-auth:${ip}`, LIMITS.auth.limit, LIMITS.auth.window);
    if (!guess.ok) return tooMany(guess.retryAfter);
    return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  }

  const [chaseRows, soonRows, chasedDone, soonDone, answered] = await Promise.all([
    prisma.guest.findMany({
      where: { eventId: event.id, ...CHASE_WHERE },
      select: { phone: true, phoneFull: true },
    }),
    prisma.guest.findMany({
      where: { eventId: event.id, ...SOON_WHERE },
      select: { phone: true, phoneFull: true },
    }),
    prisma.guest.count({
      where: { eventId: event.id, deletedAt: null, ...GUESTS_ONLY, waRemindedAt: { not: null } },
    }),
    prisma.guest.count({
      where: { eventId: event.id, deletedAt: null, ...GUESTS_ONLY, waSoonAt: { not: null } },
    }),
    prisma.guest.count({
      where: {
        eventId: event.id, deletedAt: null, ...GUESTS_ONLY,
        rsvpAnswer: { in: ["yes", "no"] },
      },
    }),
  ]);

  const chaseReach = chaseRows.filter((g) => normalizePhone(dial(g))).length;
  const soonReach = soonRows.filter((g) => normalizePhone(dial(g))).length;
  const sentLast24h = await billedLast24h(event.id);
  const phrase = countdown(event.eventDateISO);

  return NextResponse.json({
    configured: whatsappConfigured(),
    answered,
    sentLast24h,
    headroom: Math.max(0, DAILY_CAP - sentLast24h),
    phrase,
    titlePreview: phrase ? `${event.title} - ${phrase}` : event.title,
    chase: {
      awaiting: chaseReach,
      noPhone: chaseRows.length - chaseReach,
      alreadyDone: chasedDone,
    },
    soon: {
      awaiting: soonReach,
      noPhone: soonRows.length - soonReach,
      alreadyDone: soonDone,
    },
  });
}
