# Social app on Enterprised

A working social app: profiles, posts with photos, follows, likes, saves, nested comments, @mentions and notifications.
The backend is `enterprised/`, the app is `web/`. Read this file, then the one you are changing.

## Run it

    npm i enterprised-sdk wrangler && (cd web && npm i)
    npx enterprised dev          # backend on http://localhost:8787 (dashboard at /admin, key in enterprised/.dev.vars)
    cd web && npm run dev        # the app on http://localhost:5173
    cd web && npm run build      # dist/, publish with: npx enterprised deploy <project> --site web/dist --spa

## Backend (`enterprised/`)

- `schema.ts`: tables `profiles, posts, follows, likes, saves, comments, notifications`. Every row points at a **profile id**, never at the sign-in itself. Only `profiles.owner` holds `identity.tokenIdentifier`.
- `functions.ts`: every query and mutation. Read the helpers at the top first:
  - `requireMe(ctx)`: use it at the start of **every** mutation. It gets the caller from `ctx.auth.getUserIdentity()`. Never take "who is acting" from an argument.
  - `LIMITS`: text lengths, image size, posts and comments per minute.
  - `present` and `card`: the shape of a post and a person that the app receives. Add a field here and it reaches every screen.
- `worker.ts` and `wrangler.jsonc`: wiring. The `FILES` R2 binding is what makes photos work.

## The rules (keep them true, there is a test)

1. A mutation changes only things the caller owns: your posts, your comments (or comments on your post), your follows, likes, saves, and your own notifications. Check ownership with `requireMe` and compare ids; do not trust ids from the client.
2. Signed-out callers can read nothing private and change nothing.
3. Text has length limits and creation is rate limited (`rateLimit`).
4. Images are checked for type and size before they are attached (`checkImage`).
5. Mutations that can be repeated (`follow`, `like`, `save`) do nothing the second time.

`test/social.test.ts` in the SDK repo runs these against this folder. When you add a mutation, add a case: call it as another user and expect it to be refused.

## App (`web/src`)

- `session.ts`: the only file that knows how sign-in works (the built-in email code: `db.auth.requestCode`, `db.auth.verifyCode`, `db.auth.signOut`; the project's address must be the hosted one, `<app>/p/<slug>` or the site's own address). It gives `db`, the typed client. Change sign-in here and nowhere else.
- `screens.tsx`: Feed, Profile, PostPage (nested replies), Notifications, Saved, Search, SignIn, CreateProfile.
- `ui.tsx`: PostCard, Avatar, skeleton loading, `run()` (shows a mutation's error to the user).
- `useQuery(db, "feed", { limit })` is live: it re-renders when data changes. The feed asks for 20 more as the reader scrolls (`useNearEnd`).
- Types come from `enterprised/functions.ts`: a wrong function name or argument is a compile error (`npm run typecheck`).

## Extending

- A new field: add it to `schema.ts` (make it `v.optional` for existing rows), set it in the mutation, return it from `present`.
- A new screen: a function in `screens.tsx`, a case in `Shell` in `App.tsx`. Routes are `#/...` hashes.
- Not built yet: direct messages, view counts, reporting and blocking, deleting an account. Add tables and functions the same way, with `requireMe` first.
- Known limits: counts on a profile read every row (fine for hundreds, add counters beyond); the feed reads the latest posts of each person you follow (fine for hundreds of follows). Both are marked `ponytail:` in `functions.ts`.
- Anyone can attach a file id they know, because storage doesn't record who uploaded. Ids are unguessable; the file is checked to be an image.
