import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { normPhone, toE164, generatePassId } from "@/lib/ids";
import { getSessionOrganizerId } from "@/lib/auth";
import { sendRegistrationEmail } from "@/lib/mailer";
import { rateLimit, callerIp, tooMany, LIMITS } from "@/lib/rateLimit";

export async function GET(req: NextRequest) {
  const gate = await rateLimit(`rsvp-get:${callerIp(req)}`, LIMITS.read.limit, LIMITS.read.window);
  if (!gate.ok) return tooMany(gate.retryAfter);

  const slug = req.nextUrl.searchParams.get("slug") || "";
  const event = await prisma.event.findUnique({ where: { slug } });
  if (!event) return NextResponse.json({ error: "Event not found." }, { status: 404 });
  const days = await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: "asc" } });
  return NextResponse.json({
    title: event.title,
    venue: event.venue,
    address: event.address,
    /* a day's own venue wins, and an empty one falls back to the
       event's - resolved here so the page never needs to know the rule */
    days: days.map((d) => ({
      id: d.id,
      label: d.label,
      dateText: d.dateText,
      time: d.time,
      venue: d.venue || event.venue || "",
      address: d.address || event.address || "",
    })),
  });
}

/* ------------------------------------------------------------------
   Registration.

   The most exposed endpoint on the platform: no key, open to the
   whole internet by design, and it both WRITES a row and SENDS an
   email every time it succeeds.

   That second part is what makes a limit urgent rather than tidy. A
   script left running against this fills a client's guest list with
   invented people and spends our email allowance doing it - and the
   host discovers both the morning of the event.

   Twelve registrations in ten minutes from one address is far more
   than a family signing up together on the same wifi, and far less
   than anything automated is interested in.
------------------------------------------------------------------ */
export async function POST(req: NextRequest) {
  const ip = callerIp(req);
  const gate = await rateLimit(`rsvp:${ip}`, LIMITS.rsvp.limit, LIMITS.rsvp.window);
  if (!gate.ok) return tooMany(gate.retryAfter);

  const { slug, name, phone, email, partySize, dayIds } = await req.json().catch(() => ({}));

  const event = await prisma.event.findUnique({ where: { slug: String(slug || "") } });
  if (!event) return NextResponse.json({ error: "Event not found." }, { status: 404 });

  if (event.approval !== "approved") {
    return NextResponse.json({ error: "Registration is not open for this event yet." }, { status: 403 });
  }

  if (event.deadline && new Date() > event.deadline) {
    return NextResponse.json({ error: "Registration has closed." }, { status: 403 });
  }

  if (!name || String(name).trim().length < 3) {
    return NextResponse.json({ error: "Please enter your full name." }, { status: 400 });
  }
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) {
    return NextResponse.json({ error: "Please enter a valid email address." }, { status: 400 });
  }

  const cleanPhone = normPhone(phone);

  /* ----------------------------------------------------------------
     The guest's own number, kept whole.

     cleanPhone stays the matching key - it is what the unique index
     is on, what find-my-pass searches, and what the WhatsApp webhook
     looks a guest up by, so it does not change.

     fullPhone is the number as the guest typed it, in E.164. A guest
     registering from London types +44 7700 900123; the key keeps
     7700900123, which is also the shape of a Nigerian mobile, so
     without this their invitation went to a Nigerian stranger.

     Note the asymmetry on purpose: a number we cannot read is
     refused with an explanation, because this form is filled in by
     the guest themselves and they can fix it in five seconds. The
     import is more forgiving, because there the person fixing it is
     a host with eighty rows and no idea which one is wrong.
  ---------------------------------------------------------------- */
  const fullPhone = toE164(phone);

  const sessionUserId = await getSessionOrganizerId();
  if (sessionUserId && cleanPhone) {
    await prisma.user.update({ where: { id: sessionUserId }, data: { phone: cleanPhone } }).catch(() => {});
  }
  if (!cleanPhone || cleanPhone.length < 7) {
    return NextResponse.json({ error: "Please enter a valid phone number." }, { status: 400 });
  }
  if (!fullPhone) {
    return NextResponse.json({
      error: "Please check that phone number. If it is not a Nigerian number, start it with your country code, like +44 7700 900123.",
    }, { status: 400 });
  }

  const existing = await prisma.guest.findFirst({
    where: { eventId: event.id, phone: cleanPhone },
  });
  if (existing) {
    if (existing.status === "declined") {
      return NextResponse.json({ error: "Your registration was not approved." }, { status: 403 });
    }

    /* A guest the host imported before this column existed, coming
       back to the form themselves, repairs their own number by
       registering again. No duplicate, no host involvement. */
    const patch: { deletedAt?: null; status?: string; phoneFull?: string } = {};
    if (existing.deletedAt) {
      patch.deletedAt = null;
      patch.status = event.approvalMode === "auto" ? "approved" : "pending";
    }
    if (existing.phoneFull !== fullPhone) patch.phoneFull = fullPhone;

    if (Object.keys(patch).length) {
      await prisma.guest.update({ where: { id: existing.id }, data: patch }).catch(() => {});
    }
    return NextResponse.json({ passId: existing.passId });
  }

  if (event.capacity) {
    /* Capacity counts guests in the room, not crew working it, and a
       guest the host removed no longer occupies a place. Counting
       either closed registration early. */
    const count = await prisma.guest.count({
      where: { eventId: event.id, deletedAt: null, isVendor: false },
    });
    if (count >= event.capacity) {
      return NextResponse.json({ error: "Registration is full." }, { status: 403 });
    }
  }

  // Per-day capacity
  const dayList = await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: "asc" } });
  if (dayList.length) {
    const wanted = Array.isArray(dayIds) && dayIds.length ? dayList.filter((d) => dayIds.includes(d.id)) : dayList;
    for (const d of wanted) {
      if (!d.capacity) continue;
      const taken = await prisma.guestDay.count({ where: { dayId: d.id } });
      if (taken >= d.capacity) {
        return NextResponse.json({ error: `${d.label} is fully booked. Please select another day.` }, { status: 403 });
      }
    }
  }

  let passId = generatePassId();
  while (await prisma.guest.findUnique({ where: { passId } })) passId = generatePassId();

  const guest = await prisma.guest.create({
    data: {
      eventId: event.id,
      passId,
      name: String(name).trim().replace(/\s+/g, " ").slice(0, 120),
      phone: cleanPhone,
      phoneFull: fullPhone,
      email: cleanEmail.slice(0, 200),
      partySize: Math.max(1, Math.min(10, Number(partySize) || 1)),
      status: event.approvalMode === "auto" ? "approved" : "pending",
    },
  });

  // Days: save what they ticked, or every day if they ticked nothing
  const allDays = await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: "asc" } });
  if (allDays.length) {
    const chosen = Array.isArray(dayIds) && dayIds.length
      ? allDays.filter((d) => dayIds.includes(d.id))
      : allDays;
    await prisma.guestDay.createMany({
      data: chosen.map((d) => ({ guestId: guest.id, dayId: d.id })),
      skipDuplicates: true,
    });
  }

  if (guest.email) {
    /* On a multi-day event the days can run at different venues, so the
       single venue line in the email names the first day this guest is
       registered for rather than the event's default. Their card and
       the event page carry the full per-day breakdown. */
    let emailVenue = event.venue;
    if (allDays.length > 1) {
      const first = (Array.isArray(dayIds) && dayIds.length
        ? allDays.filter((d) => dayIds.includes(d.id))
        : allDays)[0];
      if (first) emailVenue = first.venue || event.venue;
    }

    await sendRegistrationEmail({
      to: guest.email,
      guestName: guest.name,
      eventTitle: event.title,
      tagline: event.tagline,
      slug: event.slug,
      passId: guest.passId,
      eventDate: event.eventDate,
      eventTime: event.eventTime,
      venue: emailVenue,
      autoApproved: event.approvalMode === "auto",
    });
    await prisma.guest.update({ where: { id: guest.id }, data: { passSentAt: new Date() } }).catch(() => {});
  }

  return NextResponse.json({ passId: guest.passId });
}
