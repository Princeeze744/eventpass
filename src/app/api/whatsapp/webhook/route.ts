import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { normalizePhone, sendText } from "@/lib/whatsapp";

export const dynamic = "force-dynamic";

/* ------------------------------------------------------------------
   GET - Meta's one-time verification handshake.
   Paste the same value into Meta's "Verify token" field as you set in
   the WHATSAPP_VERIFY_TOKEN env var.
------------------------------------------------------------------ */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  const expected = process.env.WHATSAPP_VERIFY_TOKEN || "";

  if (mode === "subscribe" && expected && token === expected) {
    return new Response(challenge || "", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }
  return new Response("Forbidden", { status: 403 });
}

/* ------------------------------------------------------------------
   Reading a guest's answer.

   Two sources, two levels of strictness.

   A quick-reply BUTTON carries one of our own fixed labels, so loose
   matching is safe and generous.

   A TYPED message is a human writing whatever they like, so it must
   match a short answer exactly. "No problem, thank you!" starts with
   "no" and must never be recorded as a decline - which is why the
   typed patterns are anchored to the whole message rather than
   searched inside it. Anything we are not sure about is ignored.
------------------------------------------------------------------ */
const BUTTON_YES = /\b(be there|attend|yes|coming|i'?ll)\b/i;
const BUTTON_NO = /\b(can'?t|cannot|sorry|no|unable)\b/i;

const TEXT_YES =
  /^(yes|yeah|yep|yes please|i'?ll be there|i will be there|i'?m coming|i am coming|coming|attending|confirm|confirmed|count me in)$/i;
const TEXT_NO =
  /^(no|nope|can'?t make it|i can'?t make it|cannot make it|i cannot make it|not coming|won'?t make it|i won'?t make it|sorry i can'?t make it|decline|unable to attend)$/i;

/* ------------------------------------------------------------------
   The reply a guest receives the moment they answer.

   These guests are often the organiser's most important invitees, and
   this message is the only thing the platform ever says to them in
   its own voice. It is written to sound like a gracious host rather
   than a system: warm, unhurried, and never instructing.

   Two constraints shape the wording:

   - WhatsApp greys out a quick-reply button permanently once tapped,
     so we must not invite a guest to tap it again. Replying with a
     word is the only route that still works.
   - "we" here is the organiser, not Story Box. The platform is
     invisible; the host is the one speaking.
------------------------------------------------------------------ */
function confirmationText(opts: {
  firstName: string;
  attending: boolean;
  title: string;
  date: string;
  time: string;
  venue: string;
}): string {
  const who = opts.firstName ? `, ${opts.firstName}` : "";

  if (opts.attending) {
    const lines = [
      `Thank you${who}. We are delighted to confirm your attendance at ${opts.title}.`,
      "",
    ];

    const when = [opts.date, opts.time].filter(Boolean).join(" at ");
    if (when) lines.push(when);
    if (opts.venue) lines.push(opts.venue);
    if (when || opts.venue) lines.push("");

    lines.push(
      "The personal invitation card above is your entry pass - please keep it safe. Kindly present the QR code at the entrance, where our team will be pleased to welcome you."
    );
    lines.push("");
    lines.push(
      "Should your plans change, simply reply NO and we will gladly update your reservation."
    );
    lines.push("");
    lines.push("It will be our pleasure to host you.");

    return lines.join("\n");
  }

  return [
    `Thank you for letting us know${who}, and for the courtesy of your reply.`,
    "",
    `You will be greatly missed at ${opts.title}.`,
    "",
    "Should your plans change, kindly reply YES and we will be delighted to reserve your place once more.",
    "",
    "We hope to have the pleasure of welcoming you on another occasion.",
  ].join("\n");
}

/* ------------------------------------------------------------------
   POST - delivery receipts, button taps and typed answers.

   Always answer 200 quickly. If we return an error Meta retries, and
   repeated failures get the webhook disabled - which would silently
   kill our status tracking mid-event.
------------------------------------------------------------------ */
export async function POST(req: Request) {
  let payload: any = null;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ ok: true });
  }

  try {
    const entries = Array.isArray(payload?.entry) ? payload.entry : [];

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];

      for (const change of changes) {
        const value = change?.value || {};

        /* ---------- delivery status ---------- */
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const s of statuses) {
          const id = String(s?.id || "");
          const status = String(s?.status || "");
          if (!id || !status) continue;

          /* never walk a status backwards - Meta can deliver these out of
             order, and "sent" arriving after "read" would lose the read */
          const rank: Record<string, number> = {
            sent: 1,
            delivered: 2,
            read: 3,
          };
          const incoming = rank[status];

          const guest = await prisma.guest.findFirst({
            where: { waMessageId: id },
            select: { id: true, waStatus: true },
          });
          if (!guest) continue;

          if (status === "failed") {
            const reason =
              s?.errors?.[0]?.title ||
              s?.errors?.[0]?.message ||
              "Delivery failed";
            await prisma.guest.update({
              where: { id: guest.id },
              data: { waStatus: "failed", waError: String(reason).slice(0, 300) },
            });
            continue;
          }

          const current = rank[guest.waStatus] || 0;
          if (incoming && incoming > current) {
            await prisma.guest.update({
              where: { id: guest.id },
              data: { waStatus: status },
            });
          }
        }

        /* ---------- button taps and typed answers ---------- */
        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const m of messages) {
          const from = normalizePhone(String(m?.from || ""));
          if (!from) continue;

          /* Meta always gives the sender in full international form, so
             this is the one number in the whole flow we can be certain
             about. Kept with a plus so everything downstream reads it as
             "country stated" rather than guessing at it. */
          const fromE164 = `+${from}`;

          let label = "";
          let typed = false;

          if (m?.type === "button") {
            /* quick-reply buttons on a template arrive as type "button" */
            label = String(m?.button?.text || m?.button?.payload || "");
          } else if (m?.type === "interactive") {
            label = String(
              m?.interactive?.button_reply?.title ||
                m?.interactive?.list_reply?.title ||
                ""
            );
          } else if (m?.type === "text") {
            /* a guest changing their mind - the button is greyed out by
               now, so a typed word is the only way back */
            label = String(m?.text?.body || "");
            typed = true;
          }
          if (!label.trim()) continue;

          let yes: boolean;
          let no: boolean;

          if (typed) {
            const t = label.trim().replace(/[.!,]+$/, "");
            yes = TEXT_YES.test(t);
            no = TEXT_NO.test(t);
          } else {
            yes = BUTTON_YES.test(label);
            no = BUTTON_NO.test(label);
          }

          /* neither matched, or both did - say nothing rather than guess */
          if (yes === no) continue;

          /* ----------------------------------------------------------
             Finding the guest who sent this.

             The full number first, exactly. Then the ten-digit key as
             a fallback, which is how every guest stored before the
             phoneFull column existed is found.

             Two queries rather than one OR, and in this order, on
             purpose: a tail match is a weaker claim than a full match.
             The last ten digits of a British number and of a Nigerian
             one can be identical, so if an exact international match
             exists it must win - otherwise a guest in London taps
             "I'll be there" and we record the RSVP against a stranger
             in Lagos, then send that stranger somebody else's
             confirmation.

             This also replaced loading 2,000 guest rows into memory on
             every single incoming message and scanning them by hand.
          ---------------------------------------------------------- */
          const pick = {
            id: true,
            name: true,
            phone: true,
            phoneFull: true,
            status: true,
            eventId: true,
          } as const;

          /* crew are never sent a guest invitation, so a message from a
             vendor's number is not an RSVP - matching one would record
             an answer nobody gave and reply with a guest confirmation */
          const base = { deletedAt: null, isVendor: false } as const;

          let match = await prisma.guest.findFirst({
            where: { ...base, phoneFull: fromE164 },
            orderBy: { waSentAt: "desc" },
            select: pick,
          });

          if (!match) {
            match = await prisma.guest.findFirst({
              where: { ...base, phone: from.slice(-10) },
              orderBy: { waSentAt: "desc" },
              select: pick,
            });
          }

          if (!match) continue;

          /* ----------------------------------------------------------
             THE GATE BUG.

             This used to record rsvpAnswer and stop there. A guest who
             tapped "I'll be there" was still sitting at status
             "pending" - so on the night, the scanner refused them.
             They had done exactly what they were asked to do, in
             writing, and were turned away at the door in front of
             other guests while somebody went to find the host.

             Answering yes IS the confirmation. There is nothing else
             the guest could possibly do.

             Only pending is promoted. If a host has deliberately
             declined somebody, a tap on an old invitation must not let
             them back in - the host's decision outranks the button.
          ---------------------------------------------------------- */
          const data: Record<string, unknown> = {
            rsvpAnswer: yes ? "yes" : "no",
            ...(no ? { declinedAt: new Date() } : { declinedAt: null }),
          };

          if (yes && match.status === "pending") data.status = "approved";

          /* the guest has just messaged us from their real number, so we
             now know it in full - repair the row for free, which is what
             makes every future message to them go to the right phone */
          if (!match.phoneFull) data.phoneFull = fromE164;

          const updated = await prisma.guest.update({
            where: { id: match.id },
            data,
            select: { name: true, phoneFull: true, eventId: true },
          });

          /* ---------- courtesy reply ----------
             Wrapped so that a failure here can never cost us the status
             updates above, and can never make us answer Meta with a 500. */
          try {
            const ev = await prisma.event.findUnique({
              where: { id: updated.eventId },
              select: {
                title: true,
                eventDate: true,
                eventTime: true,
                venue: true,
              },
            });

            if (ev) {
              const firstName = String(updated.name || "")
                .trim()
                .split(/\s+/)[0];

              await sendText({
                /* NOT the ten-digit key. That key for a British guest is
                   ten digits beginning with 7, which normalizePhone would
                   have rebuilt into a Nigerian number - so the reply to a
                   guest in London went to a stranger in Lagos, and we paid
                   for it. fromE164 is the number Meta just told us this
                   message came from, so it is always right. */
                to: updated.phoneFull || fromE164,
                body: confirmationText({
                  firstName,
                  attending: yes,
                  title: ev.title || "the event",
                  date: ev.eventDate || "",
                  time: ev.eventTime || "",
                  venue: ev.venue || "",
                }),
              });
            }
          } catch {
            /* swallow - the RSVP is already recorded, which is what matters */
          }
        }
      }
    }
  } catch {
    /* swallow - the RSVP is already recorded, which is what matters */
  }

  return NextResponse.json({ ok: true });
}
