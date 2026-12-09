# LATER.md

Ideas not in the roadmap. One line each, newest at the bottom. Nothing here is scheduled.

- 2026-11-03: Org switcher in the header for people on more than one office (requireOrg already accepts an org id).
- 2026-11-03: Vendor edit screen (today: remove and re-add).
- 2026-11-03: SMS for holds (after email notifications).

## From the foundation repo (October 2026)
The older freeze list is kept at `plans/LATER-october.md`. Still open from it: the lawyer rewrite of the engagement terms (Mastiff now makes calls); the fallback when a bank will not confirm an account; a hands-on check of BILL, Ramp and Melio bank-change behaviour; broker to supply declarations pages; the Wall log gaps the day-30 read-out found (date a number went on file, who answered at the vendor, submitter roles).

- Pixel-level masking of a full account number printed on an invoice image (the read flags it; the image is private to the office; only last four stored). Revisit when a real invoice shows one.
- Intake by forwarded email joins the same `intakes` path once the domain exists (step 1): the attachment is the image.

## 2026-12-09, after the CPA meeting
- History import at QuickBooks connection: 12 months of paid bills into a `vendor_history` table so `memory.ts` has usual ranges on day one. Not into `requests`; the read-out would count them as checked.
- Firm-level defaults (cap, multiple, hours) set once on the partner and inherited by new client offices.
- One-tap decision from the hold email (signed link), so the firm's person never opens the app for a routine release.
- Firm name and logo on client screens and the read-out PDF; "Verified by Mastiff desk" stays on the callback record.
- Let the firm make its own calls (Watch tier): the callback form open to partner role, logged the same way.
- Consolidated monthly invoice to the firm by client count.
