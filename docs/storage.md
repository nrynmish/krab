# Use of Cloudflare R2

In production KRAB stores uploaded files and PDFs in a private R2 bucket. It counts each operation and each byte in PostgreSQL, and refuses to pass limits below R2's free allowance. Development and the demo use the local disk, which is not counted. Text never goes to R2.

Cloudflare's rules are on its pages for [pricing](https://developers.cloudflare.com/r2/pricing/) and [analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/). This page follows them as of December 2026.

## Operations

| Operation     | When KRAB makes it                                                                                                                                                                                                                       | Class |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| PutObject     | Uploading a file, saving the PDF of a build, `archive restore`, the marker of the bucket's owner once or twice a day                                                                                                                     | A     |
| ListObjectsV2 | Comparing with the bucket: once at the first start, then daily and on request. One for every 1,000 objects. One more before each cleanup, for notes of other deployments                                                                 | A     |
| GetObject     | Downloads, PDF previews, project export (one for each distinct object), build inputs (one for each file), measuring files from before sizes were stored, `archive backup`, the marker before each cleanup and each group of 20 deletions | B     |
| HeadObject    | Finding out what became of an interrupted upload                                                                                                                                                                                         | B     |
| DeleteObject  | Removing objects that no project uses                                                                                                                                                                                                    | Free  |

KRAB makes no multipart uploads, copies or bucket operations, and does not repeat failed requests. The one exception is status 421, which says that a request reached the wrong server: Node's `fetch` then sends it once more, and KRAB counts one.

## Counting

An operation is counted before it is sent, in the same transaction that checks the limit. All coordinators wait for one row, `r2_state`, so requests that arrive together cannot pass a limit together. If the usage database cannot be reached, nothing is sent and the request gets status 503.

Reads and listings that arrive while another one is being counted are counted together in the next transaction. If not all of them fit below a limit, the first ones are allowed and the rest refused. If the transaction fails, none of them is sent.

Uploads work the same way, in transactions of their own: reservations and results that arrive together share one, at most 200. Each is granted or refused by itself, in the order of arrival, so a limit holds after every single one. If more are waiting, everyone's first upload comes before anyone's second, so a person with hundreds of files does not hold up others. A new upload that has waited for ten seconds is refused with status 503. If a transaction fails, none of its uploads is sent, and KRAB tries to give back reservations that may have been made. Otherwise they expire as described below.

A project export reads each distinct object once, however many paths refer to it, and all exports together read at most eight objects at a time. There is no allowance for each person, so someone who repeats exports or downloads still uses up reads for everyone.

Cloudflare does not charge for requests that it refuses for lack of authentication or permission. It does charge for others that fail. So an operation is given back only if it was certainly free:

| Result                                              | Counted | Upload     |
| --------------------------------------------------- | ------- | ---------- |
| No connection was made                              | No      | Not stored |
| 401, 403                                            | No      | Not stored |
| Other 4xx, except 408                               | Yes     | Not stored |
| 408, 5xx, timeout after 20 seconds, lost connection | Yes     | Unknown    |
| The coordinator stops in between                    | Yes     | Unknown    |

Usage can therefore be too high by a few operations, but not too low for what KRAB itself has sent, apart from the case of status 421 above.

## Storage

Storage in use is the size of all objects known to be in the bucket, plus what running uploads have reserved. Equal content is one object and belongs to the person who stored it first. KRAB's own notes under `.krab/`, a few hundred bytes each, are not included. Several unfinished uploads of the same content reserve its space once, but each counts as an operation. If the result of an upload is unknown, its reservation stays for at least five minutes. Then KRAB asks R2 with HeadObject, and keeps or drops it.

## Months

Operations belong to the UTC calendar month in which they were counted. Nothing is reset: a new month starts with a new row, and the rows of past months are kept, in total and for each person. Storage carries over. Single events are kept for 400 days.

## Reconciliation

**With the bucket.** KRAB lists the whole bucket and corrects its tables. Uploads wait for the first listing. Unknown objects are counted as found and belong to `system`. Objects that are gone are dropped, and wrong sizes are corrected. Keys that were uploaded or deleted while the listing ran are left for the next one. If any page fails, nothing changes.

**With Cloudflare's analytics**, if `CLOUDFLARE_ANALYTICS_TOKEN` is set. KRAB asks daily for the operations of the whole account in this month, and during the first three days also for the month before. If Cloudflare reports more than KRAB has counted, the difference is added to the month and counts towards the limits. Totals are never lowered. Operations of an unknown type count as Class A. A difference in storage is only written down as an event, because the listing is exact and the analytics are not.

An administrator can also enter the totals that Cloudflare's dashboard shows. This can lower an earlier correction, but not what KRAB has counted.

## Limits, alerts and cleanup

|         | Warning   | Hard limit | Included by Cloudflare | At the hard limit                                 |
| ------- | --------- | ---------- | ---------------------- | ------------------------------------------------- |
| Storage | 7 GB      | 8 GB       | 10 GB-month            | Uploads that need space are refused               |
| Class A | 700,000   | 800,000    | 1 million              | Uploads and listings are refused until next month |
| Class B | 7,000,000 | 8,000,000  | 10 million             | Reads are refused until next month                |

An upload that would pass the storage limit is refused, so uploads can stop slightly below it. Refusals have status 507. Text editing always works. An administrator can also stop all use of R2, including cleanup, until it is allowed again.

Reaching a threshold creates one alert for each resource, level and month. A refused upload or operation creates the hard one too. Alerts are sent by email through Resend if `RESEND_API_KEY`, `ALERT_FROM` and `ALERT_TO` are set. A failed attempt is repeated after one minute, then with growing pauses of up to six hours. Email never delays or blocks a file. Without a configuration the alerts wait and are shown on the administration page.

## Cleanup

Once a day KRAB looks for objects that no project, saved version or build refers to, and deletes those that have been unused, and not uploaded again, for seven days. A key cannot be uploaded while its object is being deleted. A deletion that fails does not stop the others and is tried again later.

Nothing is deleted unless all of this is certain at that moment:

- The bucket [belongs to this deployment](#who-owns-the-bucket).
- The workspace was read from the database and is the one that the bucket is bound to. If its row was lost, KRAB starts with an empty workspace that has another ID, and everything in the bucket would look unused.
- The listing of the bucket for that day was complete.

**Unusual deletions wait for an administrator.** That is the case if no object is in use at all, if more than 100 objects would go within a day, or if more than five would go that are over a quarter of all objects or bytes within a week. KRAB then deletes nothing by itself and shows a list under Administration, with at most 500 objects at a time. Approving covers exactly the objects of that list, and ends for each one that is used or uploaded again. Keeping them asks again after 30 days. Objects that KRAB has no record of uploading are always decided this way. Objects whose names KRAB could not have made are never deleted.

Deletions run in groups of 20. Before each single one KRAB confirms in the database that the group is still its own and that nobody has stopped it. A group ends after five minutes and a run after ten.

## Who owns the bucket

A copy of the database, such as a Neon branch or a restored backup, knows every object of the original. If it is started with the same bucket, it must not delete files of the original once they are unused in the copy. A number stored in the database cannot prevent that, because the copy has it too.

**The marker.** The object `.krab/owner` in the bucket names its owner: a random deployment ID, a digest of the database, the ID of the workspace, a digest of endpoint and bucket, a random number that changes, and ORIGIN as a label. It holds no credential or address of the database. The table `r2_owner` holds the other half.

**The digest of the database** covers host, port, name and internal number of the database, the server's system identifier where it may be read, and Neon's timeline if the server reports one. KRAB computes it from the live connection each time and never reads it from a table. So a copy cannot bring it along, even if it runs first.

**Provisioning.** A new deployment binds itself at its first start, before it uploads anything. It does so only if there is no marker, nothing is bound yet and the database has no uploads. In every other case a founder decides under Administration.

**Verifying.** Before each cleanup KRAB reads the marker, looks for notes of other deployments and changes the random number, first in the database and then in the marker, with requests that fail if somebody else was faster. Before each group of deletions it reads the marker again. A database that was restored to an older state, or a copy behind the same address, does not know the latest number. If the marker is missing, unreadable or different, or if R2 or the database cannot be reached, nothing is deleted. Uploads, reads and text do not depend on this.

**Copies.** A copy asks whose bucket it is when it first starts, leaves one note under `.krab/others/` and never deletes. While an administrator has stopped all use of R2 there, it asks only after that. The owner sees the note at its next cleanup and stops deleting too, because both may use the same objects, until a founder confirms. Still, give a test deployment its own bucket and credentials.

What to do:

| Situation                                                                                                                                   | Action                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| The database was moved, restored in place or upgraded to a new major version, or R2_HOST or R2_BUCKET changed. Also after `archive restore` | Stop the old deployment. Open Administration in the new one, compare the two sites named there and take over. Files keep working meanwhile   |
| "Another deployment uses this bucket too"                                                                                                   | Stop that deployment or give it its own bucket, then confirm. If it is still running, it may have uploaded files that this one deletes later |
| The marker is gone                                                                                                                          | Take over. Do not edit or delete `.krab/`                                                                                                    |

After a takeover nothing that was known before is deleted by itself. KRAB lists it, and a founder approves exactly those objects. So a takeover in the wrong place deletes no file. Take over again in the right place.

## What remains uncertain

- **Conditional requests.** The marker relies on R2 refusing a write whose condition fails, as Cloudflare documents. This was tested with KRAB's own S3 server only.
- **Neon.** Whether it reports a timeline or allows reading the system identifier was not tested. The host name of a branch differs in any case. If one of these values changes by itself, cleanup pauses until a founder takes over.
- **An identical twin.** A physical copy of the whole database server that is reached at the same address passes for the original if it runs first. It could delete files that were already unused for a week when it was copied. The original's next cleanup notices it, and then both stop.
- **The first start decides.** If a test deployment starts with production's bucket before production itself has, it becomes the owner. Production then deletes nothing until a founder takes over.
- **A process that is frozen** for more than 15 minutes between the last check and the sending of a deletion could delete a file that was uploaded again meanwhile.

- **Analytics are estimates.** Cloudflare may sample them, and they arrive late by a time that it does not state. They cannot stop a sudden rise caused by something other than KRAB.
- **Other users of the account.** The free allowance is assumed to be for the whole account. Operations of other tools and buckets are known only through analytics or a manual correction. Storage in other buckets does not count towards KRAB's limit. Other tools that write to this bucket are noticed at the next listing.
- **A GB is not defined.** KRAB uses 10⁹ bytes. If Cloudflare means 2³⁰, the limits are about 7% stricter than they look.
- **The billing period is not defined exactly.** Cloudflare averages the highest storage of each day over a period of 30 days. KRAB counts UTC calendar months and limits what is stored at any moment, which is stricter for storage. If the period starts on another day, one billing period could hold operations of two calendar months, each below its limit but together above the allowance.
- **Metadata.** Analytics report the size of metadata separately, and KRAB does not count it. Its objects have no custom metadata.
- **Storage class.** The allowance is only for Standard storage. The bucket must not move objects to Infrequent Access.
