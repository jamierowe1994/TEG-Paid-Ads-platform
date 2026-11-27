import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { findByEmail, findById, listUsers, updateUser } from "@/lib/users-store";
import {
  connectMetaRef,
  metaTokenSet,
  pageConfigured,
  parseCampaignIds,
  resolveCampaignIds,
} from "@/lib/meta";
import { syncAllBrands } from "@/lib/lead-sync";
import { brandById } from "@/lib/brands";

/**
 * Partner API - attach one Meta campaign to one agent, from the Marketing Hub.
 *
 *   POST /api/partner/campaign-link
 *   Authorization: Bearer <HUB_API_KEY>
 *   { brand, agentEmail, metaRef, move?, by? }
 *   → { ok, campaignId, campaignName, agent, movedFrom?, syncStarted }
 *   → { ok, already: true, ... }                 they already have it
 *   → 409 { error, heldBy: { name, email } }     someone else has it, no `move`
 *
 * ── Why this exists ──────────────────────────────────────────────────────
 *
 * James, 27 Nov 2026: marketing can see in the hub when a new campaign is live
 * and nobody's page is connected to it, but attaching it meant an admin opening
 * the agent's profile here and pasting an id. This is that same paste, done by
 * the hub: click the campaign, pick the person.
 *
 * ── It is the admin's "Add campaign", not a second copy of it ────────────
 *
 * The reference is verified with connectMetaRef (an ad or ad set id resolves
 * to its whole campaign, as it does when pasted), the id is appended to the
 * agent's comma list through updateUser - the one write the admin PATCH makes
 * - and who-holds-what is worked out with resolveCampaignIds, the same call
 * the lead sync routes by. So this route and the sync can never disagree about
 * who a campaign belongs to.
 *
 * ── One person per campaign ──────────────────────────────────────────────
 *
 * Two agents tagged with one campaign means only one of them gets the live
 * leads, silently. So a campaign somebody else in the brand already holds is
 * refused with 409 and their name, and only moves when the caller says `move`
 * - the hub shows who has it and asks first.
 *
 * A move is two updateUser calls, because the users store has no transaction
 * (each write is a whole-record read-merge-write). The order is deliberate:
 * ADD to the new person first, THEN take it off the old one. If the second
 * write fails, both hold it for a moment and leads still reach an agent;
 * the other order would leave nobody holding it and leads unrouted. The call
 * is safe to repeat: a retry sees the new person already has it and only
 * finishes the removal.
 *
 * ── Leads follow by the ordinary sync ────────────────────────────────────
 *
 * Nothing here touches leads. After the write it starts the normal sync
 * (syncAllBrands, the 5-minute loop's own function, which joins a run already
 * in flight) WITHOUT waiting for it, the way saving a brand's Page does. That
 * sync copies the newest leads of the campaign into the new person's funnel
 * and alerts them for anything under 24 hours old.
 *
 * ── Its own key ──────────────────────────────────────────────────────────
 *
 * HUB_API_KEY, not PARTNER_API_KEY: this is the only partner route that
 * changes who gets leads, so the hub can be cut off on its own without taking
 * TLE OS down with it. With no key set the route does not exist (404). There
 * is no default value.
 *
 * There is no audit log in this app, so the record of who did it goes where
 * provisioning already leaves its trail: an internal note on the agent
 * (adminNotes, never shown to the agent), written in the same update.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/* Agreed with James: Lettings and Property only. The hub only offers the
   action for those two; this is the same rule held on the side that writes. */
const HUB_BRANDS = new Set(["lettings", "property"]);

function hubKey(): string | null {
  const key = process.env.HUB_API_KEY;
  return key && key.trim() ? key : null;
}

/* Constant time, and no early exit on length: both sides are hashed first, so
   the comparison always runs over 32 bytes whatever was sent. */
function authorised(req: NextRequest, key: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!bearer) return false;
  const a = crypto.createHash("sha256").update(bearer).digest();
  const b = crypto.createHash("sha256").update(key).digest();
  return crypto.timingSafeEqual(a, b);
}

function fail(status: number, error: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ error, ...extra }, { status });
}

interface Person {
  name: string;
  email: string;
}

export async function POST(req: NextRequest) {
  const key = hubKey();
  if (!key) return fail(404, "Not found");
  if (!authorised(req, key)) return fail(401, "Unauthorised");

  // ── Read the request strictly: nothing is guessed or coerced ────────────
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "Send a JSON body.");
  }
  const { brand, agentEmail, metaRef, move, by } = body;
  if (typeof brand !== "string" || !brandById(brand)) {
    return fail(400, "brand must be one of Launch Pad's brand ids.");
  }
  if (!HUB_BRANDS.has(brand)) {
    return fail(403, "Campaigns can only be assigned from the hub for Lettings and Property.");
  }
  if (typeof agentEmail !== "string" || !/^\S+@\S+\.\S+$/.test(agentEmail.trim())) {
    return fail(400, "agentEmail must be an email address.");
  }
  /* Meta ids are all digits. An ad account (act_...) is refused on purpose:
     it would attach every campaign in the account to one person. */
  if (typeof metaRef !== "string" || !/^\d{5,30}$/.test(metaRef.trim())) {
    return fail(400, "metaRef must be a Meta campaign, ad set or ad id (digits only).");
  }
  if (move !== undefined && typeof move !== "boolean") {
    return fail(400, "move must be true or false.");
  }
  if (by !== undefined && (typeof by !== "string" || by.length > 120)) {
    return fail(400, "by must be a short name.");
  }
  const email = agentEmail.trim().toLowerCase();
  const who = typeof by === "string" ? by.replace(/\s+/g, " ").trim() : "";

  try {
    // ── The person ────────────────────────────────────────────────────────
    const agent = await findByEmail(email);
    if (!agent) return fail(404, "No Launch Pad account for that address.");
    if (agent.brandId !== brand) {
      return fail(409, "That person's Launch Pad account belongs to another brand.");
    }
    if (agent.deactivatedAt) {
      return fail(409, "That person's Launch Pad account is switched off, so leads would go nowhere.");
    }

    // ── The campaign, checked against Meta before anything is written ────
    if (!metaTokenSet()) return fail(503, "Meta isn't connected on this server.");
    const connection = await connectMetaRef(metaRef.trim());
    if (connection.error) return fail(400, connection.error);
    if (connection.kind !== "campaign" || connection.campaigns.length !== 1) {
      return fail(400, "That reference isn't a single campaign.");
    }
    const campaign = connection.campaigns[0];

    // ── Who holds it now, read the way the lead sync reads it ────────────
    // Stored ids can be ad or ad set ids; each resolves to its campaign.
    const team = (await listUsers()).filter((u) => u.brandId === brand);
    const holders: { id: string; name: string; email: string; keep: string[] }[] = [];
    let agentHasIt = false;
    for (const u of team) {
      const stored = parseCampaignIds(u.metaCampaignId);
      if (stored.length === 0) continue;
      const resolved = await resolveCampaignIds(stored);
      if (!resolved.includes(campaign.id)) continue;
      if (u.id === agent.id) {
        agentHasIt = true;
      } else {
        holders.push({
          id: u.id,
          name: u.name,
          email: u.email,
          keep: stored.filter((_, i) => resolved[i] !== campaign.id),
        });
      }
    }

    const agentOut: Person = { name: agent.name, email: agent.email };
    const base = { campaignId: campaign.id, campaignName: campaign.name, agent: agentOut };

    if (holders.length > 0 && move !== true) {
      return fail(409, `${holders[0].name} already has this campaign.`, {
        heldBy: { name: holders[0].name, email: holders[0].email },
        ...base,
      });
    }
    if (agentHasIt && holders.length === 0) {
      return NextResponse.json({ ok: true, already: true, ...base, syncStarted: false });
    }

    const at = new Date().toISOString();
    const stamp = who ? `from the Marketing Hub by ${who}` : "from the Marketing Hub";
    const label = `"${campaign.name}" (${campaign.id})`;

    // ── 1. Add to the new person (the admin PATCH's own write) ───────────
    if (!agentHasIt) {
      const next = [...parseCampaignIds(agent.metaCampaignId), campaign.id];
      const fromWhom = holders.length ? `, moved from ${holders.map((h) => h.name).join(" and ")}` : "";
      const saved = await updateUser(agent.id, {
        metaCampaignId: next.join(", "),
        adminNotes: [
          ...(agent.adminNotes ?? []),
          { at, text: `Campaign ${label} attached ${stamp}${fromWhom}.`.slice(0, 1000) },
        ],
      });
      if (!saved) return fail(500, "Couldn't save the campaign to that person.");
    }

    // ── 2. Then take it off whoever had it ───────────────────────────────
    const movedFrom: Person[] = [];
    for (const h of holders) {
      const current = await findById(h.id);
      const saved =
        current &&
        (await updateUser(h.id, {
          metaCampaignId: h.keep.length ? h.keep.join(", ") : null,
          adminNotes: [
            ...(current.adminNotes ?? []),
            { at, text: `Campaign ${label} moved to ${agent.name} ${stamp}.`.slice(0, 1000) },
          ],
        }));
      if (!saved) {
        return fail(
          500,
          `${agent.name} now has the campaign, but it could not be taken off ${h.name}. Try again to finish the move.`,
          base
        );
      }
      movedFrom.push({ name: h.name, email: h.email });
    }

    // ── 3. Start the ordinary sync; do not wait for it ───────────────────
    const syncStarted = await pageConfigured(brand);
    if (syncStarted) syncAllBrands().catch(() => {});

    console.log(
      `[hub-link] ${brand}: campaign ${campaign.id} -> user ${agent.id}` +
        (movedFrom.length ? ` (moved from ${holders.map((h) => h.id).join(", ")})` : "") +
        (who ? ` by ${who}` : "")
    );

    return NextResponse.json({
      ok: true,
      ...base,
      ...(movedFrom.length ? { movedFrom: movedFrom[0] } : {}),
      ...(movedFrom.length > 1 ? { alsoMovedFrom: movedFrom.slice(1) } : {}),
      syncStarted,
    });
  } catch (e) {
    return fail(502, e instanceof Error ? e.message : "Couldn't attach that campaign.");
  }
}
