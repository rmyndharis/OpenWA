# OpenWA dashboard: design and free-tier session recovery

The dashboard uses a shared mint/ink design system with light and dark surfaces, clearly grouped
navigation, translated labels, compact card borders, keyboard focus and reduced-motion support.
Existing logo, fonts, pages, access control, operations and integrations remain. No new runtime
dependencies, paid services, third-party images, remote fonts or background polling loops are added.

## Recover from a full session slot

Render Free's 512 MB profile retains the existing one-concurrent-session setting
(`MAX_CONCURRENT_SESSIONS=1`). Creating saved sessions does not make them active; starting a
session uses the slot. Pending starts also reserve a slot, so a QR-pairing or reconnecting session
can prevent another from starting. The dashboard reads the limit and occupied slots directly from
the authenticated stats endpoint. Scoped keys never receive global capacity information.

1. Open **Sessions**, check **Session capacity**, and select **Running sessions**.
2. If the running session is the one you want, continue using it (or open the QR pairing UI if
   still connecting).
3. If you need a different saved session, deliberately stop the current one. **Stop** preserves
   linked credentials and marks it stopped; unlink and delete are destructive alternatives and
   must not be used just to release capacity.
4. Refresh, switch the filter back to **All**, and start the desired session only after a slot is
   free. If the slot remains occupied while a start is still pending, wait and refresh. The server
   still enforces admission if a session starts from another tab or API client in the meantime.
5. Never increase the cap solely to bypass the error on a 512 MB instance. If you're unable to
   stop a wedged engine, review logs before using the existing explicitly confirmed Force Kill
   action. Do not automatically delete credentials or session records.

The stats are a local-process view, not a cluster-wide or billing measurement. The machine code
`SESSION_CAPACITY_REACHED` allows the UI to display a specific recovery message without exposing
other session IDs or names to a scoped key. Earlier pending reservations get priority, and existing
live engines are never preempted by a competing start.

## Recommended workflow

Keep Baileys, the existing Supabase-backed encrypted auth storage and the monitoring workflow.
Use one linked session, avoid opening Chrome engines on this free profile, and stop unused sessions
instead of unlinking them. Verify the linked session can recover after a **Manual Deploy** or restart,
then test actual message delivery to your own test number. The new UI does not change the scheduled
GitHub monitor or email configuration.
