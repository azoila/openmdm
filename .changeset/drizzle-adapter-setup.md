---
"@openmdm/drizzle-adapter": patch
"@openmdm/cli": patch
---

`drizzleAdapter` accepts a real Drizzle Postgres database. Its `db` type used to reject every one, so callers needed a cast such as `db as never`, which can now be removed.

`openmdm init` generates a `src/mdm.ts` that type-checks: it passes the required `tables`, and an `auth.getUser` that denies every admin request until you connect your own session lookup.
