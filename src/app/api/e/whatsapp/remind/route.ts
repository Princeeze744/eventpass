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
   Reminders.

   A reminder is the same invitation sent a second time to the guests
   who never answered the first one. That is a deliberate choice and
   not a shortcut: Meta must approve every template before it can be
   sent, approval takes a day or two and can be refused, and the event
   is on the 22nd. Reusing the invitation template means reminders work
   today rather than whenever Meta gets round to it.

   When a dedicated reminder template IS approved, set
   WHATSAPP_REMINDER_TEMPLATE_NAME in Vercel and this route sends that
   instead. No code change, no deploy.

   The thing this route has to get right is not sending. It is NOT
   sending. Every message costs the client money, a reminder is the
   feature most likely to be pressed twice, and a guest who receives
   the same invitation four times is worse than one who receives none.
   Hence waRemindedAt, which is written the moment a reminder succeeds
   and is never cleared.
------------------------------------------------------------------ */

const TEMPLATE =
  process.env.WHATSAPP_REMINDER_TEMPLATE_NAME ||
  process.env.WHATSAPP_TEMPLATE_NAME ||
  "event_invite";
const LANG = process.env.WHATSAPP_TEMPLATE_LANG || "en";
const SITE = process.env.NEXT_PUBLIC_SITE_URL || "https://storyboxnigeria.com";

const DAILY_CAP = 250;
const BATCH = 20;

/* Crew are never reminded about attending - they are working. */
const GUESTS_ONLY = { isVendor: false } as const;

/* Guests who received the invitation and have not answered it. The
   waStatus filter matters: there is no sense reminding somebody whose
   invitation never arrived, because the reminder would be the first
   thing they ever got and it would make no sense to them. Those guests
   need the invitation re-sent, which is the other button's job. */
/* rsvpAnswer is a non-nullable String - it holds "" until the guest
   answers, never null - so `notIn` is the correct test and not an OR
   against null. It is also the more durable one: anything that is not
   a definite yes or no counts as unanswered, whatever else ends up in
   that column later. */
const AWAITING = {
  deletedAt: null,
  isVendor: false,
  waStatus: { in: ["sent", "delivered", "read"] },
  waRemindedAt: null,
  rsvpAnswer: { notIn: ["yes", "no"] },
};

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

/* Everything billable in the last rolling 24 hours, invitations and
   reminders together, because Meta's cap does not care which of ours
   is which. Counting only one of them would let a full invitation run
   plus a full reminder run quietly go over the limit, and the
   messages past the cap simply fail. */
async function billedLast24h(eventId: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [invites, reminders] = await Promise.all([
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
  ]);
  return invites + reminders;
}

export async function POST(req: Request) {
  const ip = callerIp(req);
  const gate = await rateLimit(`waremind:${ip}`, LIMITS.write.limit, LIMITS.write.window);
  if (!gate.ok) return tooMany(gate.retryAfter);

  let body: { slug?: string; key?: string; dryRun?: boolean } = {};
  try {
    body = await req.json();
  } catch {
    /* empty body is fine */
  }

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

  const awaiting = (await prisma.guest.findMany({
    where: { eventId: event.id, ...AWAITING },
    select: { id: true, name: true, phone: true, phoneFull: true, passId: true },
    orderBy: { waSentAt: "asc" },
  })) as Row[];

  /* a guest with no usable number cannot be reminded, and must not be
     counted as though they could be */
  const reachable = awaiting.filter((g) => normalizePhone(dial(g)));

  const sentLast24h = await billedLast24h(event.id);
  const headroom = Math.max(0, DAILY_CAP - sentLast24h);

  const alreadyReminded = await prisma.guest.count({
    where: { eventId: event.id, deletedAt: null, ...GUESTS_ONLY, waRemindedAt: { not: null } },
  });

  if (body.dryRun) {
    return NextResponse.json({
      dryRun: true,
      awaiting: reachable.length,
      noPhone: awaiting.length - reachable.length,
      alreadyReminded,
      sentLast24h,
      headroom,
      willSend: Math.min(reachable.length, headroom),
      template: TEMPLATE,
      names: reachable.slice(0, 15).map((g) => g.name),
    });
  }

  if (!reachable.length) {
    return NextResponse.json({
      sent: 0, failed: 0, remaining: 0, done: true, alreadyReminded,
      message: "Everyone who has not answered has already had a reminder.",
    });
  }

  if (headroom === 0) {
    return NextResponse.json({
      sent: 0, failed: 0, remaining: reachable.length, capReached: true, sentLast24h,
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
        template: TEMPLATE,
        lang: LANG,
        imageUrl: cardUrl,
        bodyParams: [g.name, event.title, event.eventDate, event.eventTime, event.venue],
      });

      if (r.ok) {
        sent++;
        /* waRemindedAt ONLY. waStatus and waMessageId belong to the
           invitation and the host still needs to see whether that was
           delivered and read - a reminder must not overwrite that
           history, and the delivery receipts for this second message
           are deliberately left unmatched rather than clobbering it. */
        await prisma.guest.update({
          where: { id: g.id },
          data: { waRemindedAt: new Date() },
        });
      } else {
        failed++;
        errors.push({ name: g.name, phone: r.to, error: r.error });
        /* no waRemindedAt on failure, so this guest is picked up again
           next time rather than silently skipped forever */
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
    sent,
    failed,
    remaining,
    done: remaining === 0,
    alreadyReminded: alreadyReminded + sent,
    sentLast24h: sentLast24h + sent,
    headroom: Math.max(0, headroom - sent),
    errors: errors.slice(0, 10),
    fatal,
  });
}

/* status read for the panel */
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

  const [rows, alreadyReminded, answered] = await Promise.all([
    prisma.guest.findMany({
      where: { eventId: event.id, ...AWAITING },
      select: { phone: true, phoneFull: true },
    }),
    prisma.guest.count({
      where: { eventId: event.id, deletedAt: null, ...GUESTS_ONLY, waRemindedAt: { not: null } },
    }),
    prisma.guest.count({
      where: {
        eventId: event.id, deletedAt: null, ...GUESTS_ONLY,
        rsvpAnswer: { in: ["yes", "no"] },
      },
    }),
  ]);

  const awaiting = rows.filter((g) => normalizePhone(dial(g))).length;
  const sentLast24h = await billedLast24h(event.id);

  return NextResponse.json({
    awaiting,
    noPhone: rows.length - awaiting,
    alreadyReminded,
    answered,
    sentLast24h,
    headroom: Math.max(0, DAILY_CAP - sentLast24h),
    configured: whatsappConfigured(),
    template: TEMPLATE,
    dedicatedTemplate: Boolean(process.env.WHATSAPP_REMINDER_TEMPLATE_NAME),
  });
}
