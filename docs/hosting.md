# Hosting feasibility

Reviewed provider documentation on 28 December 2026. These are planning limits. No accounts were provisioned, quotas reserved or deployment tested.

| Service | Implications for this beta |
| --- | --- |
| [Render web service](https://render.com/docs/free) | 750 free instance hours per workspace per calendar month. After 15 minutes without inbound activity a service can sleep. Waking can take about one minute, which misses a two-second cold-start goal. The free database expires after 30 days. Render advises against production use of free instances. Do not add synthetic traffic to prevent sleep. |
| [Neon PostgreSQL](https://neon.com/pricing) | The free plan lists 100 CU-hours per project per month, 1 GB of storage and 5 GB of egress per project. Instant restore is limited to up to six hours or 1 GB of changes. Use independent backups. Measure write amplification from the single workspace row before expanding access. KRAB asks an idle database once an hour, so that it can sleep. |
| [Cloudflare R2](https://developers.cloudflare.com/r2/pricing/) | Standard includes 10 GB-month, one million Class A operations and ten million Class B operations each month. Storage and operations can incur overages. KRAB counts its own use and stops at 8 GB, 800,000 Class A and 8,000,000 Class B operations. See [storage](storage.md). |
| [OpenRouter](https://openrouter.ai/docs/api_reference/limits) | For accounts with less than 10 purchased credits, free variants have a 20 requests/minute and 50 requests/day limit. Ten people sharing that daily allowance average five requests each. Choose only approved free models, check provider data retention, keep billing disabled and confirm key quotas before sharing documents. |
| [Vercel Hobby](https://vercel.com/docs/plans/hobby) | A separate frontend needs a compatible origin, session and WebSocket deployment plan. Check project eligibility and team permissions before considering it. |

The current deployment candidate is one HTTPS origin serving the static Next.js export, Fastify API and WebSocket upgrades. Run a single coordinator. Put durable state on PostgreSQL and a private bucket. A proxy in front of it must accept bodies of 21 MB and let an upload take five minutes. KRAB ends a request that has not arrived after ten minutes. Each person or worker key has at most three bodies over 1 MB in progress at once, and further ones wait. There is no limit for all people together, so allow memory for as many uploads as your members make at once. Exports need a temporary directory on disk with room for up to six files of 512 MiB. Test provider sleep, active WebSocket sessions, deployment restarts, account limits, cold loads, upload sizes and a restore drill on a disposable project before inviting users.

The ₹0 target is unproven. Monitor storage, API calls, builds, network use and available database compute. Do not enable billable overages to make a trial pass.
