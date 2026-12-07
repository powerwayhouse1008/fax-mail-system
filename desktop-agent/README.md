# Windows Fax Mail Agent

This agent lets the web application queue a fax for a Windows PC. It supports:

- `windows_fax`: Windows Fax and Scan / a fax server. This mode passes the recipient number automatically.
- `sharp_pcfax`: prints the queued PDF through SumatraPDF, fills the SHARP recipient dialog, and starts transmission. This requires the SHARP PC-Fax driver and an interactive signed-in Windows session.

## Install

1. Apply `supabase/schema.sql` and set the same strong `DESKTOP_FAX_AGENT_KEY` on the web server and agent.
2. Run `build.bat` on Windows.
3. Create `%APPDATA%\FaxMailAgent\config.json` from `config.example.json`. Printer names must exactly match **Settings > Printers & scanners** (for example `SHARP MX-2661 FAX`).
4. Run `dist\FaxMailAgent\FaxMailAgent.exe` (keep the `_internal` folder next to it). Register it as a logon scheduled task so it always receives jobs while the SHARP dialog can be automated.

Automated installation after building (recommended: talk to Supabase directly):

```powershell
.\install-agent.ps1 -SupabaseUrl "https://<project-ref>.supabase.co" -SupabaseAnonKey "<anon-or-publishable-key>" -AgentKey "same-value-as-DESKTOP_FAX_AGENT_KEY"
```

Each PC uses a distinct `agent_id`; select that ID in the web app. Treat `agent_key` as a password.

## Supabase direct mode (no Vercel usage)

When `supabase_url` and `supabase_anon_key` are set, the agent claims and completes jobs through the
`desktop_fax_claim_job` / `desktop_fax_complete_job` RPCs in `supabase/schema.sql`, so polling never
invokes a Vercel function. Setup:

1. Run the latest `supabase/schema.sql` in the Supabase SQL editor. It enables RLS on every table, so the
   anon key on the PC cannot read data directly (the web app uses the service role key and is unaffected).
2. Register the agent key (same value as `DESKTOP_FAX_AGENT_KEY`):

   ```sql
   insert into public.desktop_fax_agent_keys (key_hash, label)
   values (encode(digest('<agent-key>', 'sha256'), 'hex'), 'office')
   on conflict do nothing;
   ```

3. Use the project's **anon / publishable** key (Project Settings > API) — never the service role key.

Without those two settings the agent falls back to `server_url` (`/api/desktop-fax/jobs` on Vercel).

## Polling and quiet hours

The agent backs off while the queue is empty (in `server_url` mode every poll is one Vercel function invocation):

- `poll_seconds` (default `5`): interval right after a job was received.
- `max_poll_seconds` (default `60`): longest interval while idle; the wait doubles up to this value.
- `quiet_start_hour` / `quiet_end_hour` (default `0` / `7`): nightly pause in the PC's local time. The agent neither polls nor sends faxes from 00:00 to 07:00; jobs queued at night stay pending and are sent after 07:00. Set both to the same value to disable.
