# Apna Mistri Admin Dashboard

Static admin UI served by the unified backend at `/admin`
(e.g. http://localhost:3000/admin). It talks to `/api/admin/*` and
`/api/auth/*` on the same origin; there is no separate admin server or
database. Configure `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `backend/.env`
(see `backend/.env.example`); never commit real credentials.
