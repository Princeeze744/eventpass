export function normPhone(p: string | null | undefined): string {
  if (!p) return "";
  return p.replace(/\D/g, "").slice(-10);
}

/* ------------------------------------------------------------------
   The full international number, kept beside the matching key.

   normPhone above keeps the last ten digits and nothing else. That is
   exactly right for FINDING a guest - 0803…, +234803… and 234803…
   all reduce to the same key, so a guest is recognised however the
   number was typed. It is exactly wrong for SENDING, because the ten
   digits it keeps are the ones after the country code.

   +44 7700 900123  ->  7700900123   the 44 is gone
   +61 412345678    ->  1412345678   the 6 is gone
   +1  5551234567   ->  5551234567   the 1 is gone

   Worse than losing them: 7700900123 is ten digits beginning with 7,
   which is also the shape of a Nigerian mobile - so a British number
   was being rebuilt as a Nigerian one and the invitation sent to
   whoever owns it. We pay for that message.

   So the matching key stays exactly as it is, untouched, and the full
   number is stored alongside it. Nothing about finding guests changes;
   only what we hand to WhatsApp.

   A leading + is kept on purpose. It is not decoration - it is the
   number telling us its country was stated rather than guessed, and
   normalizePhone in lib/whatsapp.ts reads it that way.
------------------------------------------------------------------ */
export function toE164(raw: string | null | undefined, defaultCc = "234"): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  let d = s.replace(/\D/g, "");
  if (!d) return null;

  if (d.startsWith("00")) {
    /* 00 is the old way of writing + */
    d = d.slice(2);
  } else if (s.startsWith("+")) {
    /* the country was stated - take it as given */
  } else if (d.startsWith(defaultCc) && d.length >= 12) {
    /* already international, written without the plus */
  } else if (d.startsWith("0")) {
    /* a local number. Note this is genuinely ambiguous: 07700900123
       is a valid UK mobile AND the shape of a Nigerian one, and
       nothing in the digits can tell them apart. We resolve it to the
       event's own country, which is right nearly always - and why a
       foreign number must be given with its + and country code. */
    d = defaultCc + d.slice(1);
  } else if (d.length === 10 && /^[789]/.test(d)) {
    /* a Nigerian mobile whose leading zero Excel ate */
    d = defaultCc + d;
  } else {
    /* anything else is a guess, and a guessed number is a message
       delivered to a stranger at our expense */
    return null;
  }

  if (d.length < 8 || d.length > 15) return null;
  return `+${d}`;
}

/* ------------------------------------------------------------------
   A pass ID is a bearer token: whoever holds one can open that
   guest's pass. So its length is a security decision, not a
   cosmetic one.

   Six characters over this 32-character alphabet is about 1.07
   billion combinations. That is ample against a person typing, and
   nothing against a script - with a few thousand live passes, a few
   hundred guesses a second finds a real one inside an hour.

   Ten characters is about 1.1 QUADRILLION - a million times harder,
   which with rate limiting in front of it puts it out of reach for
   good. The cost is four more characters in a URL nobody types by
   hand.

   The alphabet leaves out 0/O, 1/I/L and U on purpose, so a code read
   aloud down a phone line or typed off a screen cannot be mistaken.

   Passes already issued keep working. This only governs new ones.
------------------------------------------------------------------ */
const PASS_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PASS_LENGTH = 10;

export function generatePassId(): string {
  /* crypto rather than Math.random: Math.random is predictable from
     prior outputs, which for a token is the whole ball game */
  const bytes = new Uint8Array(PASS_LENGTH);
  crypto.getRandomValues(bytes);

  let out = "";
  for (let i = 0; i < PASS_LENGTH; i++) {
    out += PASS_ALPHABET[bytes[i] % PASS_ALPHABET.length];
  }
  return `SB-${out}`;
}
