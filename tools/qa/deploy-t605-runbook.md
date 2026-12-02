# T-6.05 — Production deployment runbook: migration 008 (NFR-14)

**Status: NOT RUN. Nothing in this document has been executed against
production. Every step below requires explicit approval from the project owner
first.**

Audience: the person who will apply migration 008 to the Supabase project
`bkkucygiubmthozdarta`. Read the whole file before running anything.

---

## 0. What this migration does, and what it does not do

Migration 008 (`supabase/migrations/008_lock_down_rls_public_policies.sql`,
587 lines, one transaction) closes the NFR-14 gap in three ways:

1. Deletes every RLS policy in schema `public` that is visible to `public`,
   `anon` or `authenticated` (the nine `for all using (true)` policies from
   001/003), and re-asserts a single `service_role` policy per table.
2. Revokes all table, column and sequence privileges from `public`, `anon` and
   `authenticated` on the nine application tables, then grants `select, insert,
   update, delete` to `service_role` only — and revokes `truncate`, `trigger`,
   `references` from `service_role` as well.
3. Resets the default privileges for **every** owner found in `pg_class`,
   `pg_default_acl` and `current_user`, so tables created in the future are not
   handed to `anon` again (R7).

It does **not** touch data, does not disable RLS, creates no new public policy
and grants nothing to `anon`, `authenticated` or `PUBLIC`.

It **cannot repair** the following, and no step here attempts to:

- The privileges `anon` / `authenticated` hold on objects **outside** schema
  `public` (e.g. `auth`, `storage`). Out of scope for NFR-14.
- The role attributes of `supabase_admin`. Step 3 measures whether the executing
  role may alter its default privileges; if not, the migration refuses.
- Whether migration **006** was ever applied. Step 2 measures that separately.
  If 006 never ran, 008 step 4 still closes the RPC boundary for `public`,
  `anon` and `authenticated`, so 008 covers it — but 006's status is still
  reported, not assumed.

### The one thing that must not be guessed

The role that the **Supabase migration runner** (CLI / CI / dashboard
"apply migrations") uses is **not proven** to be the same role the SQL Editor
uses. Step 2 measures the role that is actually running the queries. If the
migration will be applied by a different mechanism, step 2 must be repeated in
that mechanism. See §3.4.

---

## 1. Prerequisites

| Prerequisite | Why | How to satisfy |
|---|---|---|
| Owner approval, in writing | This changes production security posture | Ask; record the approval and its date |
| A maintenance window | The migration takes an `ACCESS EXCLUSIVE` lock on nine tables via `revoke`/`grant` and `alter default privileges`; concurrent writes will block | Pick a low-traffic window; tell active users |
| Dashboard access with SQL Editor | Steps 2 and 5 run read-only SQL | Project owner or an org member with SQL Editor |
| The approved file | Bytes matter | Take `sha256sum supabase/migrations/008_lock_down_rls_public_policies.sql`; it must equal **`9c132410b7f988124dd619f495767a694181b1d53490396628b2a229c4982710`**. If it differs, stop — the reviewed file is not the file being deployed |
| The preflight file | Step 2 | `tools/qa/preflight-t605.sql` in the same commit |
| A rollback file | Step 7 | The commented DOWN block at the end of 008, extracted in §7 |
| A place to save output | Audit trail | Save step 2 and step 5 results as text |

Do **not** put the `service_role` key, the anon key, the database password or
a connection string into any file used here. The preflight does not need one;
the SQL Editor does not need one.

**Precondition to know before you start:** production is already past migration
009. This is not a "run everything from 001" deployment. Only 008 (and 006, if
§2 shows it is not closed) is outstanding.

---

## 2. Backup and initial-state verification (read-only)

### 2.1 Backup

Migration 008 contains no DML and cannot lose rows, but a backup is still
required, because a failed step in a panic could tempt an operator into
improvising. Take one via **Dashboard → Database → Backups → Create backup**
(or confirm a recent daily backup exists and note its timestamp). Record:

- backup timestamp you will restore from if needed;
- who verified it exists.

### 2.2 Record the initial state

Run, and save the output of, in the SQL Editor:

```sql
-- paste the entire contents of tools/qa/preflight-t605.sql
```

Read the results in this order and record each answer:

| Check | What to record | Pass condition |
|---|---|---|
| **Q1** | `current_user`, `is_superuser`, `is_inherit` | note them; they identify the role that is actually running |
| **Q2** | whether `postgres` and `supabase_admin` exist and their attributes | both should exist |
| **Q3** | verdict per owner | **`OK` for every existing owner.** Any `BLOCKED` → stop, see §6 |
| **Q4** | the owner set 008 will visit, and its verdicts | report it; if a role you did not expect appears, stop and ask |
| **Q5** | owner of the nine tables | note; if not `postgres`, the executing role must still be able to alter defaults for that owner or Q3/Q4 already flagged it |
| **Q6** | owner of `update_member_profile` | note |
| **Q7** | default-ACL rows and `leaks_to_non_server` | expects leaks to be present *before* deployment — this is the "before" baseline |
| **Q8** | policies and `visible_to_public` | expects **9** rows `visible_to_public = true` before deployment |
| **Q9** | table grants to non-server roles | expects non-zero before deployment |
| **Q10/Q11** | column/sequence grants to non-server roles | record |
| **Q12** | `service_role` privileges, `has_excess` | expects `has_excess = true` before deployment (TRUNCATE/TRIGGER/REFERENCES present) |
| **Q13/Q14** | RPC `EXECUTE` ACL and the 006 verdict | record `OPEN` / `CLOSED` / `NO FUNC` |
| **Q15** | whether the migrations ledger exists | record only; **absence does not mean migrations were not applied** |

### 2.3 Confirm the "before" picture matches the expected one

The expected pre-deployment picture, from the production report that motivated
this work:

- Q8: nine policies with `roles = {public}`, `cmd = ALL`, `qual = true`,
  `with_check = true`;
- Q9: `anon` and `authenticated` holding broad table privileges;
- Q7: open default ACLs for **both** `postgres` and `supabase_admin`;
- Q12: `service_role` still holding `TRUNCATE`/`TRIGGER`/`REFERENCES`.

If any of these already looks closed, migration 008 (or part of it) may
already have run. Stop and reconcile with §5 before deploying. Do not re-run
blindly: 008 is written to be idempotent, but an unexpected "before" state
means the assumptions in this runbook are wrong.

---

## 3. Role checks

### 3.1 What 008 requires

008 requires, for every owner role `X` it finds:

```
pg_has_role(current_user, X, 'USAGE') OR rolsuper(current_user)
```

`'MEMBER'` is **not** the right test. A `NOINHERIT` member reports
`MEMBER = true` but `USAGE = false`, and PostgreSQL still rejects
`alter default privileges for role X` with *permission denied*. This was
measured, and 008 uses the `USAGE` predicate deliberately.

008 also requires the executing role to **own** the tables (to `revoke all on
table`) and the RPC (to `grant execute`). It does **not** require ownership to
`revoke` on the function.

### 3.2 The decision gate

From Q3 and Q4:

| Reading | Action |
|---|---|
| every owner `OK` | proceed to §4 |
| any owner `BLOCKED` | **stop.** 008 will abort with a message naming the owner. Do not deploy |
| a role you did not expect among Q4 owners | **stop** and ask. Someone created objects or default ACLs under a role this runbook did not plan for |
| Q3 `N/A (role absent)` | acceptable — an absent role cannot own anything |

### 3.3 If blocked

The fix is to give the performing role `USAGE` on the named owner role
(`grant <owner> to <performing_role>;`, with `INHERIT`). **This is a role
change and is itself a production change, so it needs the same approval.**
Prefer, if possible, to perform the migration as a role that already has the
authority (e.g. a superuser), rather than widening a role's memberships.

### 3.4 Proving the runner is the role you measured — or marking BLOCKED

The SQL Editor's `current_user` is the role that ran the preflight. The
Supabase migration runner may be a different role. **This cannot be proven from
the SQL Editor.**

- If migration 008 will be applied **by pasting it into the SQL Editor**, then
  the role measured in §2.2 Q1 is the role that will apply it, and the
  limitation is closed.
- If it will be applied **by `supabase db push` or CI**, then re-run
  `tools/qa/preflight-t605.sql` through that mechanism, or run it as the same
  role, and record `current_user` again.
- Until one of the above is done, treat the runner's authority as
  **BLOCKED — not proven.**

### 3.5 Migration 006, separately

Q13/Q14 answer this without assuming anything from the function's existence:

- `CLOSED` — `PUBLIC`, `anon` and `authenticated` do not hold `EXECUTE`;
  `service_role` does. 006 is in effect.
- `OPEN` — a non-server role still holds `EXECUTE`. Either 006 never ran, or
  the function was dropped and recreated after it (a fresh `CREATE FUNCTION`
  re-grants `EXECUTE` to `PUBLIC`; `CREATE OR REPLACE` does not).
- `NO FUNC` — migration 005 did not run. Stop: the schema is not what this
  runbook assumes.

Whatever Q14 says, 008 step 4 revokes `EXECUTE` from `public`, `anon` and
`authenticated` and grants it to `service_role` — so deploying 008 closes the
RPC boundary either way. Record the 006 verdict anyway; it is evidence about
the migration history, not about 008.

---

## 4. Execution order

One transaction. Do not split it, do not run statements out of order, do not
"fix" a step interactively.

1. Confirm §1 prerequisites, §2 backup, §2.3 expected "before" state, and §3.2
   gate are all satisfied. If any is not, stop.
2. Open the SQL Editor (**New query**).
3. Paste the file **exactly** from
   `supabase/migrations/008_lock_down_rls_public_policies.sql` — sha256
   `9c132410b7f988124dd619f495767a694181b1d53490396628b2a229c4982710`. Do not
   edit it, do not remove the `begin;`/`commit;`.
4. Run it **once**, as a single execution.
5. Read the result. There are exactly two acceptable outcomes:
   - **success** — proceed to §5;
   - **an error mentioning an owner role** — 008 refused before changing
     anything (that is the authority gate working). The transaction rolled
     back. Go to §6.1.
   - Any other error — the transaction rolled back. Go to §6.2.
6. Do **not** re-run 008 to "be sure". It is idempotent, but a second run is
   not evidence and adds a second audit entry. Verify with §5 instead.

### Why one transaction matters

Every `revoke`, `grant` and `alter default privileges` in 008 is inside
`begin; … commit;` (lines 78 and 559). If any assertion in step 5 fails, the
whole thing rolls back and production is exactly as it was before. Running the
statements one at a time in the SQL Editor would destroy that property: a
failure halfway would leave the database in a half-locked state that no
assertion protects.

---

## 5. Post-migration verification (read-only)

Re-run the whole of `tools/qa/preflight-t605.sql`. Expected:

| Check | Expected after 008 |
|---|---|
| **Q3/Q4** | unchanged verdicts (still `OK`) — authority does not change |
| **Q7** `leaks_to_non_server` | **no row true**. Only `service_role` (and the owner) appear in the ACLs |
| **Q8** `visible_to_public` | **no row true**; every policy role is `{service_role}` |
| **Q9** | **zero rows** — no table grant to `anon`/`authenticated`/`PUBLIC` |
| **Q10** | **zero rows** — no column grant to non-server roles |
| **Q11** | **zero rows** — no sequence grant to non-server roles |
| **Q12** `has_excess` | **no row true**; `service_role` has exactly `DELETE, INSERT, SELECT, UPDATE` on each of the nine tables |
| **Q13/Q14** | `CLOSED` — `EXECUTE` only for the owner and `service_role` |

**One reading Q12 cannot give you.** Q12 inspects `role_table_grants`, i.e. the
privileges on tables that exist now. It says nothing about the default
privileges that future tables will inherit. Measured on PGlite (PostgreSQL 19):
after 008, `pg_default_acl` for `supabase_admin` still reads
`{service_role=arwdm/supabase_admin}` — the `m` (MAINTAIN) is in the stored
ACL text even though 008's comment says it is not granted. This does not grant
`service_role` any extra capability that was measured: `ANALYZE`, which was the
candidate, is permitted to any role that can read the table, with or without
`MAINTAIN` (measured: `ANALYZE` succeeds on a table with no grant at all on
PG 19). Treat it as a deviation between the comment and the stored state, and
record the actual `pg_default_acl` text for both owners in the audit trail
rather than assuming it reads exactly `arwd`.
| **Q15** | unchanged |

Then verify the application still works. From the running app (or its REST
surface as the server), exercise:

- create a project (POST /api/projects) and read it back by code;
- add a member, then list members;
- record and read an event;
- read tasks for a fresh project;
- edit a member profile through `update_member_profile`, and confirm the edit
  persists.

These are the paths the `test/security/route-handlers-on-locked-schema.test.ts`
suite covers locally; a green local suite means a failure here points at the
deployment, not at the code.

Finally, confirm `anon` really is shut out from the internet-facing surface:
with the project's anon key (never the service key), a plain REST read of one
of the nine tables should return no rows or an error, **not data**. This is the
external proof that the RLS gap is closed; the catalogue queries above prove
the grants, this proves the effect.

Record all results. Save the before/after preflight output together as the
deployment audit trail.

### Known limits of verification

- **Row counts drift.** A third party is actively writing to this project, so
  comparing row counts before and after proves nothing. Do not use them.
- **`service_role` bypasses RLS** by design, so a successful `service_role`
  read tells you nothing about whether RLS policies are correct. Use Q8 and
  the anon-key check for that.
- **The migrations ledger may be absent** (Q15). If so, 008's application is
  evidenced by Q7/Q8/Q9/Q12 readings, not by a ledger row.

---

## 6. Procedure to halt if something goes wrong

### 6.1 008 aborted with an authority message

1. **Do not retry, do not edit the file, do not wrap it in anything.**
2. The transaction rolled back: production is unchanged. Confirm by re-running
   Q7/Q8/Q9 — they must still show the "before" state.
3. Note the owner name(s) in the message. Decide whether to grant `USAGE`
   (a production change of its own, needing approval) or to run the migration
   as a role that already has the authority.
4. Return to §3.

### 6.2 008 aborted for any other reason

1. The transaction rolled back; confirm with Q7/Q8/Q9 that the "before" state
   is intact.
2. Copy the full error message and the statement it names.
3. **Do not improvise a partial run.** Do not run the remaining pieces by hand,
   and do not disable RLS or open a policy to "get the app working".
4. If the application is degraded, decide between: restoring the backup (§2.1)
   or rolling forward with a corrected file after review. Either is a decision
   for the owner, not for the person at the keyboard.
5. Report back with the exact error.

### 6.3 Something looks wrong after a successful commit

If §5 shows the security state is correct but the application is failing, the
cause is more likely application configuration than the RLS change — but treat
it as an incident. Capture the error, then decide between rollback (§7) and a
fix. **Rolling back reopens the NFR-14 gap** (§7.3).

---

## 7. Rollback and its consequences

### 7.1 How

008 ends with a commented-out DOWN block (lines 561–587). Extract it into a new
SQL Editor query and run it as **one transaction**. **Read it first — it is
narrower than "undo 008".** In full, it:

| Direction | Statement in the DOWN block | Restores |
|---|---|---|
| Policies | `drop policy` for the nine `service_role` policies, then `create policy … for all using (true) with check (true)` for each table | the original nine permissive policies — **this is the NFR-14 gap coming back** |
| Table grants | `grant all on table <9 tables> to anon, authenticated, service_role;` | the pre-008 broad table grants, and `service_role`'s `TRUNCATE`/`TRIGGER`/`REFERENCES` (R8 undone as a side effect of `all`, not as its own statement) |

**It does not restore**, and a rollback performed with this block alone leaves
these in place:

- **Default privileges (R7).** 008 rewrote `pg_default_acl` for every owner.
  The DOWN block has no `alter default privileges` statement, so the lockdown
  of future tables **stays applied**. Reopening it requires separate
  `alter default privileges` statements that are not in the file.
- **Sequence grants.** 008 revoked sequence privileges from the non-server
  roles; the DOWN block does not grant them back. If any code path relies on
  non-server roles touching a sequence, it will stay broken after rollback.
- **The RPC boundary.** 008 step 4 revoked `EXECUTE` from `public`, `anon`
  and `authenticated`; the DOWN block does not re-grant it, so
  `update_member_profile` **stays closed to anon after rollback**. If 006 was
  also applied, that is the intended production state anyway.

So: the DOWN block reverts the **policies and table privileges** — the
internet-facing part, which is the part that matters for "the app is down" —
but not the default-privilege, sequence, column or RPC changes. If a complete
reversion to the true pre-T-6.01 state is required, restore the backup from
§2.1 instead; it is the only thing that restores `pg_default_acl`, the
sequence grants and the column grants exactly.

Measured, by applying 008 to a production-shaped schema, then applying the
extracted DOWN block:

| Reading | before 008 | after 008 | after DOWN |
|---|---|---|---|
| policies visible to `public` | 9 | 0 | **9** |
| table grants to non-server roles | 126 | 0 | **126** |
| default-ACL rows leaking | 2 | 0 | **0** (not restored) |
| `EXECUTE` reachable by anon/authenticated | 2 | 0 | **0** (not restored) |
| `service_role` rows with TRUNCATE/TRIGGER/REFERENCES | 27 | 0 | **27** |

That is the behaviour this runbook describes, and it is the behaviour an
operator should expect.

### 7.2 Wrap it in `begin; … commit;`

Same reason as §4: a half-applied rollback is worse than a half-applied
migration.

### 7.3 Consequences — read before rolling back

1. **The NFR-14 gap is fully reopened for existing tables.** Every table in
   schema `public` becomes readable and writable by anyone with the anon key,
   which is public. Any third party can insert, update and delete rows. This is
   the exact condition T-6.01 found.
2. **The RPC stays closed** (the DOWN block does not re-grant `EXECUTE`). If a
   reversion to the original state is truly wanted, that needs extra statements
   that are not in the file; the runbook does not provide them.
3. **Default privileges stay locked down.** Tables created later are *not* handed
   to `anon`. A rollback therefore does not restore that part of the original
   state, and it also does not re-open the part that would leak future tables.
4. **`service_role` regains `TRUNCATE`** (via `grant all`), so a bug in the
   server path could empty a table, not just delete rows.
5. **Rollback does not restore `supabase_admin`'s original default ACL.** 008
   overwrote it and the DOWN block does not touch it. Neither does the DOWN
   block restore sequence grants. Only a backup restore (§2.1) restores those
   exactly.
6. **Rollback is not a data operation.** No rows are lost by 008 or by its
   rollback. If a rollback is motivated by data loss, the cause is elsewhere.

### 7.4 When rollback is the right call

Only when the application is broken in a way that cannot be fixed forward
within the window, **and** the owner accepts the consequences in §7.3 in
writing. A security regression is a real cost; it is usually better to fix
forward.

**Reopening the policies or privileges is not an acceptable security
rollback.** This has to be said plainly, because it is the tempting move
during an incident: reaching for the DOWN block, or any equivalent
`grant all … to anon, authenticated` or `create policy … using (true)`, to
make a failing request succeed. That does not revert a risky change to a safe
state — it reinstates the vulnerability NFR-14 exists to close, on a database
that holds real user data and is reachable from the public internet with the
anon key. A deployment that must be undone to keep the app serving is a failed
deployment, not a completed one; the correct response is to fix forward with a
reviewed file, or to keep the app degraded while the cause is found. Rolling
back the *security posture* is a decision for the owner with the risks in §7.3
stated in full, never an emergency step taken by whoever is at the keyboard.

---

## 8. What remains unverified after this runbook is executed

Even a fully successful deployment leaves these open, and they must not be
reported as closed:

| Question | Why it stays open |
|---|---|
| Did the migration runner use the role we measured? | §3.4; unprovable from the SQL Editor |
| Was migration 006 applied as a history entry? | We can prove its *effect* is closed (Q14 `CLOSED`), not that the migration file ran |
| Is RLS correct for roles other than `anon`/`authenticated`? | NFR-14 scopes the public roles; other roles are out of scope |
| Does anything outside schema `public` leak? | Out of scope |
| Is rate limiting in place? | NFR-17, not implemented, separate task |

**NFR-14 is not complete until §5 succeeds in production and its output is
recorded — and not merely because migration 008 exists in the repository.**
