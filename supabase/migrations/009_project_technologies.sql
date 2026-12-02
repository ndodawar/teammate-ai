-- Migration: Project context for AI task-template generation (PRD 5.1, 12)
--
-- T-6.09 audit finding: `projects` had only (id, code, title, description,
-- deadline, created_at). The task requires generating tasks from "judul,
-- deskripsi, dan teknologi proyek", but no technology field existed anywhere —
-- not in the table, not in the creation form, not in POST /api/projects.
--
-- The PRD (5.1 Project Management, 12 Data Model) describes a project as having
-- a name, a deadline and an access link; it does NOT enumerate a `technologies`
-- column. Adding it is therefore an EXPLICIT PRODUCT DECISION taken with the
-- owner during T-6.09, not something read off the PRD. It is recorded that way
-- in docs/STATUS.md so a later reader does not mistake it for a PRD requirement.
--
-- Shape: a nullable text[] rather than a join table.
--   - NULL means "the owner did not say", which is different from "no
--     technologies". Generation must treat NULL as unknown, never as empty, so
--     it cannot claim a project has no backend when nobody answered.
--   - An array of short labels is the whole requirement; a join table would add
--     an id space, an ordering column and a second write path for no gain.

alter table projects
    add column if not exists technologies text[];

-- Existing rows keep NULL: no fabricated technology list is backfilled.
comment on column projects.technologies is
    'Free-form technology labels entered by the project owner (e.g. Next.js, PostgreSQL). NULL = not specified.';
