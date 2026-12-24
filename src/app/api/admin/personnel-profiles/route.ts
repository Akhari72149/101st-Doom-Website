import { NextResponse } from "next/server";
import { getPostgresPool, withPostgresTransaction } from "@/lib/postgres/pool";
import { requestHasSameOrigin, requirePageAccess } from "@/lib/route-permissions";
import { structure } from "@/data/structure";
import { serviceNumberError } from "@/lib/recruitment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PERMISSION = "admin.personnel-profiles";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DISCORD_ID = /^\d{17,20}$/;
const INACTIVE_STATUSES = ["removed", "retired", "transferred"];

type PersonnelAction = "update-name" | "update-join-date" | "update-number-designation" | "update-discord" | "unlink-discord" | "reactivate" | "set-reservist" | "reassign-discord-roles";

function normalizeDiscordId(value: unknown) {
  const trimmed = String(value || "").trim();
  const direct = trimmed.match(/^(?:<@!?(\d{17,20})>|(\d{17,20}))$/);
  if (direct) return direct[1] || direct[2];
  try {
    const url = new URL(trimmed);
    if (!["discord.com", "www.discord.com", "discordapp.com", "www.discordapp.com"].includes(url.hostname.toLowerCase())) return "";
    return url.pathname.match(/^\/users\/(\d{17,20})\/?$/)?.[1] || "";
  } catch {
    return "";
  }
}

function slotRoleIds(slotId: string | null) {
  if (!slotId) return [];
  for (const section of structure) {
    for (const child of section.children || []) {
      for (const role of child.roles || []) {
        if (role.slotId === slotId) {
          return (role.discordRoleIds || []).filter((id) => /^\d{16,22}$/.test(id));
        }
      }
    }
  }
  return [];
}

function isRealDate(value: string) {
  if (!DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function GET(request: Request) {
  if (!(await requirePageAccess(request, PERMISSION, "read"))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = new URL(request.url).searchParams;
  const query = (params.get("q") || "").trim().slice(0, 100);
  const view = params.get("view") === "inactive" ? "inactive" : "active";

  try {
    const [result, ranks] = await Promise.all([
      getPostgresPool().query(
      `select personnel.id,
              personnel.name,
              personnel.birth_number,
              personnel.rank_id,
              personnel.discord_id,
              personnel.ts_id,
              personnel.status,
              personnel.slotted_position,
              personnel.reservist_since,
              to_char(personnel.created_at, 'YYYY-MM-DD') as join_date,
              ranks.name as rank_name,
              (select count(*)::integer from public.personnel_certifications awarded
               where awarded.personnel_id = personnel.id) as certification_count,
              coalesce(
                (select jsonb_agg(
                  jsonb_build_object(
                    'id', definitions.id,
                    'name', definitions.name,
                    'discordRoleId', definitions.cert_id
                  ) order by definitions.name
                )
                 from public.personnel_certifications awarded
                 join public.certifications definitions on definitions.id = awarded.certification_id
                 where awarded.personnel_id = personnel.id),
                '[]'::jsonb
              ) as certifications,
              (select jsonb_build_object(
                  'steamId', links.steam_id,
                  'displayName', links.steam_display_name,
                  'profileUrl', coalesce(links.steam_profile_url, 'https://steamcommunity.com/profiles/' || links.steam_id),
                  'linkedAt', links.linked_at
                )
               from public.personnel_steam_links links
               where links.personnel_id = personnel.id and links.revoked_at is null
               order by links.linked_at desc nulls last limit 1) as steam_link,
              (select jsonb_build_object(
                  'id', accounts.id,
                  'username', accounts.username,
                  'displayName', coalesce(accounts."displayUsername", accounts.name, accounts.username),
                  'disabled', accounts.disabled,
                  'matchType', case when accounts.id = personnel.auth_user_id then 'linked' else 'name-match' end
                )
               from public.app_auth_users accounts
               left join public.profiles profiles on profiles.id = accounts.id
               where accounts.id = personnel.auth_user_id
                  or (personnel.auth_user_id is null and lower(coalesce(profiles.display_name, accounts."displayUsername", accounts.name, accounts.username)) = lower(personnel.name))
               order by (accounts.id = personnel.auth_user_id) desc, accounts.disabled asc
               limit 1) as website_account,
              coalesce(
                (select jsonb_agg(to_jsonb(history) order by history.created_at desc)
                 from (
                   select audit.id::text as id,
                          audit.action,
                          audit.details,
                          audit.created_at,
                          coalesce(accounts."displayUsername", accounts.name, processor.name, 'System') as actor
                   from public.audit_logs audit
                   left join public.app_auth_users accounts on accounts.id = audit.user_id
                   left join public.personnel processor on processor.id = audit.processed_by
                   where audit.target_personnel_id = personnel.id
                     and audit.action = any(array[
                       'JOIN_DATE_UPDATED','NUMBER_DESIGNATION_UPDATED','DISCORD_LINKED','DISCORD_LINK_CHANGED','DISCORD_UNLINKED','PERSONNEL_REMOVED',
                       'PERSONNEL_RETIRED','PERSONNEL_TRANSFERRED','PERSONNEL_REACTIVATED',
                       'PERSONNEL_RESERVIST_STARTED','PERSONNEL_RESERVIST_ENDED','RANK_CHANGED',
                       'DISCORD_ROLES_REASSIGNED'
                     ])
                   order by audit.created_at desc nulls last
                   limit 12
                 ) history),
                '[]'::jsonb
              ) as recent_history,
              coalesce(
                (select jsonb_agg(jsonb_build_object(
                    'reference', cases.reference,
                    'kind', cases.case_kind,
                    'summary', cases.summary,
                    'status', cases.status,
                    'detachmentBan', exists(
                      select 1 from public.disciplinary_case_actions actions
                      join public.disciplinary_action_catalog catalog on catalog.id=actions.catalog_action_id
                      where actions.case_id=cases.id and catalog.slug='detachment-ban'
                    )
                  ) order by cases.created_at desc)
                 from public.disciplinary_cases cases
                 where cases.personnel_id=personnel.id
                   and cases.status in ('active','appealed')
                   and (cases.case_kind='da' or cases.expires_at>now())),
                '[]'::jsonb
              ) as disciplinary_notes,
              (select jsonb_build_object(
                  'requestedAt', repair.created_at,
                  'updatedAt', max(outbox.updated_at),
                  'total', count(outbox.id)::integer,
                  'pending', count(outbox.id) filter (where outbox.status='pending')::integer,
                  'processing', count(outbox.id) filter (where outbox.status='processing')::integer,
                  'succeeded', count(outbox.id) filter (where outbox.status='succeeded')::integer,
                  'dead', count(outbox.id) filter (where outbox.status='dead')::integer,
                  'lastError', (array_agg(outbox.last_error order by outbox.updated_at desc)
                    filter (where outbox.last_error is not null))[1]
                )
               from lateral (
                 select audit.created_at
                 from public.audit_logs audit
                 where audit.target_personnel_id=personnel.id
                   and audit.action='DISCORD_ROLES_REASSIGNED'
                 order by audit.created_at desc
                 limit 1
               ) repair
               left join public.discord_role_outbox outbox
                 on outbox.payload->>'discordId'=personnel.discord_id
                and outbox.event_type=any(array['USER_ROLE_INIT','CERT_ROLE_SYNC','SLOT_ROLE_SYNC'])
                and outbox.created_at>=repair.created_at-interval '1 second'
                and outbox.created_at<repair.created_at+interval '2 minutes'
               group by repair.created_at) as role_repair_status
       from public.personnel personnel
       left join public.ranks ranks on ranks.id = personnel.rank_id
       where ($1 = '' or personnel.name ilike '%' || $1 || '%')
         and case when $2 = 'inactive'
           then lower(coalesce(personnel.status, '')) = any($3::text[])
           else lower(coalesce(personnel.status, '')) <> all($3::text[])
         end
       order by personnel.name
       limit 100`,
      [query, view, INACTIVE_STATUSES],
      ),
      getPostgresPool().query("select id,name,rank_level from public.ranks order by rank_level,name"),
    ]);

    return NextResponse.json({ personnel: result.rows, ranks: ranks.rows });
  } catch (error) {
    console.error("[personnel-profiles] Read failed", error);
    return NextResponse.json({ error: "Failed to load personnel profiles" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!requestHasSameOrigin(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }

  const body = await request.json().catch(() => null) as {
    name?: string;
    action?: PersonnelAction;
    personnelId?: string;
    joinDate?: string;
    numberDesignation?: string;
    discordId?: string;
    keepCertificationIds?: string[];
    reason?: string;
    rankId?: string;
    reservist?: boolean;
  } | null;
  const action = body?.action;
  const personnelId = String(body?.personnelId || "");
  const validActions: PersonnelAction[] = ["update-name", "update-join-date", "update-number-designation", "update-discord", "unlink-discord", "reactivate", "set-reservist", "reassign-discord-roles"];

  if (!action || !validActions.includes(action)) {
    return NextResponse.json({ error: "Invalid personnel action" }, { status: 400 });
  }

  const requiredAccess: "edit" | "full" = action === "reactivate" ? "full" : "edit";
  const auth = await requirePageAccess(request, PERMISSION, requiredAccess);

  if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID.test(personnelId)) {
    return NextResponse.json({ error: "Invalid personnel action" }, { status: 400 });
  }

  try {
    const result = await withPostgresTransaction(async (client) => {
      const person = await client.query<{
        id: string;
        name: string;
        birth_number: string | null;
        discord_id: string | null;
        status: string | null;
        join_date: string;
        rank_id: string | null;
        slotted_position: string | null;
        reservist_since: string | null;
      }>(
        `select id, name, birth_number, discord_id, status, rank_id, slotted_position, reservist_since,
                to_char(created_at, 'YYYY-MM-DD') as join_date
         from public.personnel where id=$1 for update`,
        [personnelId],
      );
      if (!person.rowCount) throw new Error("NOT_FOUND");
      const current = person.rows[0];

      if (action === "update-name") {
        const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
        if (!name || name.length > 100 || name === current.name) throw new Error("INVALID_NAME");
        const duplicate = await client.query(
          `select 1 from public.personnel where id<>$1 and lower(name)=lower($2)
           and lower(coalesce(status,'')) not in ('removed','retired') limit 1`,
          [personnelId, name],
        );
        if (duplicate.rowCount) throw new Error("NAME_IN_USE");
        await client.query("update public.personnel set name=$2 where id=$1", [personnelId, name]);
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,'PERSONNEL_NAME_UPDATED',$3)`,
          [auth.userId, personnelId, `Name changed from ${current.name} to ${name}`],
        );
        return { name };
      }

      if (action === "update-join-date") {
        const joinDate = String(body.joinDate || "");
        if (!isRealDate(joinDate)) throw new Error("INVALID_DATE");
        await client.query("update public.personnel set created_at=$2::date where id=$1", [personnelId, joinDate]);
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,'JOIN_DATE_UPDATED',$3)`,
          [auth.userId, personnelId, `Join date changed from ${current.join_date} to ${joinDate}`],
        );
        return { joinDate };
      }

      if (action === "update-number-designation") {
        const numberDesignation = String(body.numberDesignation || "").trim();
        if (serviceNumberError(numberDesignation)) throw new Error("INVALID_NUMBER_DESIGNATION");
        if (numberDesignation === (current.birth_number || "").trim()) throw new Error("NUMBER_DESIGNATION_NO_CHANGE");
        const existing = await client.query<{ name: string }>(
          `select name from public.personnel
           where birth_number=$1 and id<>$2
             and lower(coalesce(status,''))<>all($3::text[])
           limit 1`,
          [numberDesignation, personnelId, ["removed", "retired"]],
        );
        if (existing.rowCount) throw new Error("NUMBER_DESIGNATION_IN_USE");
        const previous = (current.birth_number || "").trim();
        await client.query("update public.personnel set birth_number=$2 where id=$1", [personnelId, numberDesignation]);
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,'NUMBER_DESIGNATION_UPDATED',$3)`,
          [auth.userId, personnelId, previous ? `Number designation changed from ${previous} to ${numberDesignation}` : `Number designation set to ${numberDesignation}`],
        );
        return { numberDesignation };
      }

      if (action === "update-discord") {
        const discordId = normalizeDiscordId(body.discordId);
        if (!DISCORD_ID.test(discordId)) throw new Error("INVALID_DISCORD");
        if (discordId === (current.discord_id || "").trim()) throw new Error("DISCORD_NO_CHANGE");
        const existing = await client.query<{ name: string }>(
          "select name from public.personnel where discord_id=$1 and id<>$2 limit 1",
          [discordId, personnelId],
        );
        if (existing.rowCount) throw new Error("DISCORD_IN_USE");
        await client.query("update public.personnel set discord_id=$2 where id=$1", [personnelId, discordId]);
        const previous = (current.discord_id || "").trim();
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,$3,$4)`,
          [
            auth.userId,
            personnelId,
            previous ? "DISCORD_LINK_CHANGED" : "DISCORD_LINKED",
            previous
              ? `Discord account changed from ending ${previous.slice(-4)} to ending ${discordId.slice(-4)}`
              : `Discord account linked ending ${discordId.slice(-4)}`,
          ],
        );
        return { discordId };
      }

      if (action === "unlink-discord") {
        if (!(current.discord_id || "").trim()) throw new Error("NOT_LINKED");
        await client.query("update public.personnel set discord_id=null where id=$1", [personnelId]);
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,'DISCORD_UNLINKED','Discord account unlinked from personnel profile')`,
          [auth.userId, personnelId],
        );
        return { discordId: "" };
      }

      if (action === "set-reservist") {
        if (INACTIVE_STATUSES.includes((current.status || "").toLowerCase())) throw new Error("INACTIVE_PROFILE");
        const reservist = body.reservist === true;
        if (reservist === Boolean(current.reservist_since)) throw new Error("NO_CHANGE");
        await client.query(
          reservist
            ? "update public.personnel set reservist_since=now(), slotted_position=null where id=$1"
            : "update public.personnel set reservist_since=null where id=$1",
          [personnelId],
        );
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,$3,$4)`,
          [
            auth.userId,
            personnelId,
            reservist ? "PERSONNEL_RESERVIST_STARTED" : "PERSONNEL_RESERVIST_ENDED",
            reservist
              ? `Moved to reservist status${current.slotted_position ? `; previous slot ${current.slotted_position} cleared` : ""}`
              : "Returned from reservist status",
          ],
        );
        return { reservistSince: reservist ? new Date().toISOString() : null };
      }

      if (action === "reassign-discord-roles") {
        if (INACTIVE_STATUSES.includes((current.status || "").toLowerCase())) throw new Error("INACTIVE_PROFILE");
        if (!(current.discord_id || "").trim()) throw new Error("NOT_LINKED");

        const baseRoles = await client.query<{ queued_count: number }>(
          "select public.enqueue_personnel_reactivation($1) as queued_count",
          [personnelId],
        );
        const currentSlotRoles = slotRoleIds(current.slotted_position);
        const slotResult = await client.query<{ queued_id: string | null }>(
          "select public.enqueue_slot_role_sync($1,$2,$3,$4,$5,$6) as queued_id",
          [personnelId, current.slotted_position, null, !current.slotted_position, currentSlotRoles, []],
        );
        const slotQueued = slotResult.rows[0]?.queued_id ? 1 : 0;
        const queuedCount = Number(baseRoles.rows[0]?.queued_count || 0) + slotQueued;
        await client.query(
          `insert into public.audit_logs(user_id,target_personnel_id,action,details)
           values($1,$2,'DISCORD_ROLES_REASSIGNED',$3)`,
          [
            auth.userId,
            personnelId,
            `Queued ${queuedCount} Discord role repair event(s) for current rank, slot, and certifications`,
          ],
        );
        return { discordEventsQueued: queuedCount };
      }

      const status = (current.status || "").toLowerCase();
      if (!INACTIVE_STATUSES.includes(status)) throw new Error("ALREADY_ACTIVE");
      const reason = String(body.reason || "").trim().replace(/\s+/g, " ").slice(0, 500);
      const rankId = String(body.rankId || "");
      if (reason.length < 3) throw new Error("REASON_REQUIRED");
      if (!UUID.test(rankId)) throw new Error("INVALID_RANK");
      const rank = await client.query<{ name: string }>("select name from public.ranks where id=$1", [rankId]);
      if (!rank.rowCount) throw new Error("INVALID_RANK");
      const keepIds = [...new Set((body.keepCertificationIds || []).map(String))];
      if (keepIds.some((id) => !UUID.test(id))) throw new Error("INVALID_CERTIFICATIONS");

      const awarded = await client.query<{ certification_id: string }>(
        "select certification_id from public.personnel_certifications where personnel_id=$1",
        [personnelId],
      );
      const existing = new Set(awarded.rows.map((row) => row.certification_id));
      if (keepIds.some((id) => !existing.has(id))) throw new Error("INVALID_CERTIFICATIONS");

      if (keepIds.length) {
        await client.query(
          "delete from public.personnel_certifications where personnel_id=$1 and not (certification_id = any($2::uuid[]))",
          [personnelId, keepIds],
        );
      } else {
        await client.query("delete from public.personnel_certifications where personnel_id=$1", [personnelId]);
      }
      await client.query(
        "update public.personnel set status=null, rank_id=$2, rank_effective_at=case when rank_id is distinct from $2 then now() else rank_effective_at end, slotted_position=null where id=$1",
        [personnelId, rankId],
      );
      if (current.rank_id !== rankId) {
        await client.query(
          `insert into public.rank_history(personnel_id,discord_id,old_rank_id,new_rank_id,changed_at)
           values($1,$2,$3,$4,now())`,
          [personnelId, current.discord_id, current.rank_id, rankId],
        );
      }
      const queued = await client.query<{ queued_count: number }>(
        "select public.enqueue_personnel_reactivation($1) as queued_count",
        [personnelId],
      );
      await client.query(
        `insert into public.audit_logs(user_id,target_personnel_id,action,details,old_rank_id,target_rank_id)
         values($1,$2,'PERSONNEL_REACTIVATED',$3,$4,$5)`,
        [
          auth.userId,
          personnelId,
          `Reactivated from ${current.status} as ${rank.rows[0].name}; retained ${keepIds.length} certification(s). Reason: ${reason}`,
          current.rank_id,
          rankId,
        ],
      );
      return { status: null, rankId, retainedCertificationCount: keepIds.length, discordEventsQueued: queued.rows[0].queued_count };
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    const known: Record<string, [string, number]> = {
      INVALID_NAME: ["Enter a different name of up to 100 characters", 400],
      NAME_IN_USE: ["An active personnel profile already uses that name", 409],
      NOT_FOUND: ["Personnel profile not found", 404],
      INVALID_DATE: ["Enter a valid join date", 400],
      INVALID_NUMBER_DESIGNATION: ["Enter exactly five digits; the number cannot begin with 0 or use a blocked value", 400],
      NUMBER_DESIGNATION_IN_USE: ["An active personnel profile already uses that number designation", 409],
      NUMBER_DESIGNATION_NO_CHANGE: ["That number designation is already assigned to this profile", 409],
      INVALID_DISCORD: ["Enter a valid Discord user ID", 400],
      DISCORD_IN_USE: ["That Discord account is already linked to another personnel profile", 409],
      DISCORD_NO_CHANGE: ["That Discord account is already linked to this profile", 409],
      NOT_LINKED: ["This profile does not have a Discord account linked", 409],
      ALREADY_ACTIVE: ["This personnel profile is already active", 409],
      INACTIVE_PROFILE: ["Inactive profiles cannot be placed in reserves", 409],
      NO_CHANGE: ["The personnel profile already has that reservist status", 409],
      REASON_REQUIRED: ["Enter a reactivation reason", 400],
      INVALID_RANK: ["Select a valid rank", 400],
      INVALID_CERTIFICATIONS: ["Invalid certification selection", 400],
    };
    if (known[code]) return NextResponse.json({ error: known[code][0] }, { status: known[code][1] });
    if (error && typeof error === "object" && "code" in error && String(error.code) === "23505") {
      const message = action === "update-number-designation"
        ? "An active personnel profile already uses that number designation"
        : "That Discord account is already linked to another personnel profile";
      return NextResponse.json({ error: message }, { status: 409 });
    }
    console.error("[personnel-profiles] Update failed", error);
    return NextResponse.json({ error: "Failed to update personnel profile" }, { status: 500 });
  }
}
