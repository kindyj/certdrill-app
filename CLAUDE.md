# CLAUDE.md

Guidance for Claude Code when working in this repository.

**CertDrill** is a study site for certification exams (certdrill.com): a React frontend, an Express backend and one PostgreSQL database, built around active recall with AI-generated questions and AI grading.

## This repository is public; a private one sits beside it

**Everything attached to this repository is public:** files, commit messages, branch names, pull request titles, bodies and review comments, code comments and test names. Nothing secret or personal goes in any of them.

| | Public: `kindyj/certdrill-app` (this repo) | Private: `kindyj/certdrill` |
| --- | --- | --- |
| Holds | all code, CI and the two deploy workflows | every issue, the board (Project 1), planning and operations notes, the pre-split git history |
| Takes code changes | yes, all of them | no |

- **A bare `#N` anywhere in this repo is an issue or pull request on the private repo** (the code was split out on 2026-12-18 and its comments predate that). Cite one of this repo's own pull requests as `kindyj/certdrill-app#N`.
- **Every issue is filed on the private repo,** with `gh issue create -R kindyj/certdrill`. Issues are switched off here. Never transfer or copy a private issue's text into this repo.
- **A pull request here closes its issue with the full form:** `Fixes kindyj/certdrill#N`. The short `Fixes #N` would point at this repo.
- **The private checkout is the folder beside this one whose `origin` is `kindyj/certdrill`** (`git -C <folder> remote get-url origin`). Before reviewing a pull request or working on anything about security, abuse, cost or hosting, read its `CLAUDE.md` first and follow what it says to read. If that checkout is not on the machine, stop and say so.

### What may be written here

- **The test:** could a stranger use the description to abuse the site, cost the owner money, take it down or reach someone else's data? If yes, or if unsure, it stays private.
- **Never describe a weakness here until its fix is deployed.** That covers how a limit can be got round, what an attacker would send, which protection is missing, and what was measured. Write it on the private issue or in the register.
- **A fix for a weakness gets a neutral branch name, title and body** ("Tighten request handling") that say what the change does, not how the gap is used. The diff is public once pushed, so keep code comments and test names to what the code does.
- **A review comment carries the verdict and only the findings that are safe to publish.** A reviewer returns security findings to the session that launched it, which records them privately; if one blocks the change, the comment says "Verdict: REQUEST CHANGES" and that the reason was returned privately. Brief every reviewer with this rule.
- **Public text that already describes an unfixed weakness is reported to Josh,** who decides whether it is edited. An edit draws attention and the history keeps the old text.

## How work ships

`master` is branch-protected (strict, admins included). Everything goes branch → pull request → merge, and **a merge that touches `backend/**` or `frontend/**` deploys to production.**

```bash
git config core.hooksPath .githooks   # once per clone: pre-push (blocks master) + pre-commit (gitleaks)
```

A pull request merges when four required checks are green: **`secret-scan`, `backend`, `frontend`, `schema-drift`**, the four jobs in `.github/workflows/ci.yml`.

- **Actions in `.github/workflows/` are pinned to full commit SHAs with the version in a trailing comment, and the CI database image is pinned by digest;** Dependabot (`.github/dependabot.yml`) proposes the action bumps, not the image digest's.
- **Adding a job to `ci.yml` does not make it required.** The contexts list in branch protection does.
- **Strict means up to date with `master`.** After any merge, every other open pull request must be updated (`gh pr update-branch N`) and pass again, so a stack merges one at a time.
- **`schema-drift` fails a branch whose `backend/migrations/` is ahead of production.** It reads `GET /ready` on the live app, needs no secret, and fails closed when it cannot read the answer. It blocks every pull request while any migration is unapplied.
- **The npm-audit gates fail only on high or critical advisories that have a non-breaking fix.** Never weaken the gate to clear a failure. Check a fix with the gate's own filter from `ci.yml` (`severity` plus `fixAvailable === true` over `npm audit --json`), not by reading `npm audit`'s summary.
- **When `npm audit fix` stops with `ERESOLVE` naming react and msal, add an `overrides` entry in `frontend/package.json`** (it already carries some), then `npm install --legacy-peer-deps`. The conflict is `@azure/msal-react` peering on an older react, the same one `npm ci --legacy-peer-deps` works around in CI; it only blocks the tree rewrite.
- **CI never builds or tests the frontend.** Run `npm run build` in `frontend/` before merging a frontend change. The frontend has jest tests, which run with `CI=true npx react-scripts test --watchAll=false` in `frontend/`. The backend has tests (`npm test` in `backend/`).
- **A deploy takes about two minutes to serve new code** after the workflow reports success. Poll for a marker in a response instead of trusting the workflow's conclusion.

## Architecture

### Authentication

- The frontend signs in through Azure AD B2C with MSAL (`authconfig.js`). Every authenticated API call goes through the `useAuthFetch` hook, which adds and refreshes the token.
- The backend validates the JWT (`middleware/auth.js`), resolves the user from the token (`middleware/resolveUser.js`), and gates admin routes with `middleware/adminOnly.js`.
- Roles are stored in the `user_roles` table. The frontend reads them from `GET /api/me` through `useRoles()` (`src/context/RolesContext.js`).

### AI

- **Every Claude call goes through `askClaude` (`functions/claude.js`):** a prompt and a JSON schema in, the parsed object out, with one deadline over retries and continuations, and one `ai_usage` JSON log line (tokens, searches, seconds). It throws `ClaudeCallError` for a timeout, a refusal, a truncated or an unusable answer, so a caller never writes on a missing verdict. OpenAI does the embeddings and comment moderation only.
- **The model is a setting per caller:** `CLAUDE_MODEL_*`, defaults in `functions/claudeModels.js`. Before changing a default or `QuestionValidityCheck.txt`, run the review over about 30 stored questions and the same questions with a wrong option as the answer: the review withdraws questions, so a stricter model or wording quietly empties the bank.
- **The web search tool keeps `allowed_callers: ['direct']`.** Through code execution (the tool's default) Haiku lost the results, repeated the search until `max_uses`, and answered from memory.
- **Tests replace the SDK with `functions/claudeSdk.testutil.js`,** installed before the caller is required, so no test makes a paid call.
- **Question generation:** `functions/generateQuestion.js`, which holds the only `INSERT INTO questions` in the backend. It returns an array. A scheduled call asks for `SCHEDULED_QUESTIONS_PER_CALL` questions (default 5), never more than the topic is short of; a user's request asks for one. Each is checked on its own against the bank and against the ones accepted before it in the same call, and the rest are stored when one is refused.
- **Duplicate questions:** `functions/duplicateCheck.js`. A candidate repeats an existing question in its topic when the two question embeddings are at or above 0.80 cosine **and** the two correct answers' embeddings are at or above 0.65; wording alone cannot tell a repeat from a contrasting question. `generateQuestion` shows the model the topic's questions with their answers (`functions/questionPrompt.js`). When every question of a scheduled call is refused, it asks once more, with the rejected candidates added to that list, before `too_similar` is thrown; a user's request gets one attempt, because a second model call outlasts the time the Study page waits. Each attempt is a paid model call inside one `generateQuestion` call, so one usage row. Every candidate that came close in wording logs one `duplicate_check` JSON line with both similarities, rejected or not: read those before changing either threshold.
- **Grading:** free-text answers are compared with the stored answer by embedding similarity (`functions/similarity.js`, `functions/getEmbeddingsFromOpenAI.js`); the same embeddings stop duplicate questions.
- **Lab guides:** `routes/newLabGuide.js`. **YouTube links:** `functions/callYoutube.js`.
- **Every YouTube Data API request goes through `functions/youtubeClient.js`,** an axios instance with a 15-second timeout; plain `axios` has none and waits forever for an upstream that never answers. A new call uses the client too, and `functions/youtubeClient.test.js` shows how to test one against a server that never answers.
- **Comment moderation:** `routes/questionComments.js` sends each new comment to the moderation API and rejects flagged text with a 400.
- **Prompts live in `backend/prompts/*.txt`,** never inline in JS.

### Cron jobs (`server.js`)

All are registered with `{ timezone: 'UTC' }`.

| Schedule (UTC) | Job | What it does |
| --- | --- | --- |
| `0 0 * * *` | `generateTodayQuestion` | questions for a random topic (the homepage's daily question does not depend on it) |
| `0 0-21/3` + `30 1-22/3` | `generateDeficitQuestion` | largest deficit first |
| `10 0-21/3` + `40 1-22/3` | `generateNearCompleteQuestion` | smallest deficit first |
| `20 0-21/3` + `50 1-22/3` | `generateLowestCountQuestion` | fewest questions first |
| `0 2 * * *` | `checkVideoRatings` | alerts on low-rated videos |
| `0 3 * * *` | `runNightlyValidityChecks` | checks a ninetieth of the bank and soft-deletes questions scoring ≤89 (sets `deleted_at`); a check with no verdict leaves the question alone, and three provider failures in a row end the run |
| `0 4 * * *` | `validateTopic` | topic URLs and currency |
| `0 * * * *` | `sendDailyReminders` | hourly push at each user's `notify_hour` |

`labGuideRunner` is commented out on purpose because of its cost per run. Do not re-enable it.

### The daily question: `GET /api/daily-question`

Public, before auth, read by the homepage teaser. Each UTC day it serves one live question in a live topic from the existing bank, the same for everyone; nothing is generated for it and no table records it (`routes/dailyQuestion.js`).

- **The rule:** rank every candidate by `sha256` of the UTC date and the question id; the first is the day's question. A rank depends only on the date and the question's own id, so an unchanged bank gives the same pick in every process and after a restart, and withdrawing other questions never changes it.
- **The pick is remembered and re-read by id.** Each process ranks once per date, and requests that arrive while a ranking runs share it. Every request re-reads the remembered question by id, with both `deleted_at IS NULL` filters. The state lives inside `setupDailyQuestion`, so each call (each test app) starts empty.
- **Withdrawing the pick or its topic** makes the re-read miss. The bank is ranked again and everyone moves to the next question for the date, which stays for the rest of the day even if the first is restored.
- **An empty or failed ranking is not remembered;** the next request ranks again.
- **A question added during the day does not displace the pick.** After a restart it does if it ranks first for the date, 1 chance in N+1 per added question for a bank of N. No column reliably records when a question was created, so the ranking cannot leave out the day's additions. Two processes that rank at different times can differ for the same reason.
- **The date comes from the app's clock** (`toISOString`), so tests set it with node:test's Date mock: `routes/dailyQuestion.db.test.js`, and `routes/dailyQuestion.test.js` for requests that finish out of order.

### Whether the scheduled AI jobs still work: `GET /health/ai`

Public. 503 when no scheduled call has stored a question, or no nightly run has given a verdict, for 60 hours (`functions/aiJobHealth.js`), or when that cannot be read. `.github/workflows/ai-jobs.yml` asks once a day and fails on it, and GitHub emails that failure. `/health` carries the same states and stays 200.

- **It is read from what the jobs leave in the database,** never from memory or from the fact that a job ran: every call can fail while the crons fire on time.
- **Each job records its own result as one `ai_usage` row:** `question_stored` for a scheduled call that stored something, `question_reviewed` for a nightly run that gave a verdict. They are not calls: leave them out of any count of calls, and out of `SCHEDULED_SOURCES`.
- **`questions.last_validated` does not show that the review works:** it defaults to the time a question was added, and the admin's check stamps it too.
- **A pause, or a cap of 0, is not a stop.** After one longer than 60 hours, 503 until the next stored question.
- **GitHub switches a scheduled workflow off after 60 days without activity in the repository,** and says so by email.

### Pausing question generation: `QUESTION_GENERATION_PAUSED`

One environment variable stops every path that creates a question, and the adding of new topics. It is read at call time, so it is switched with an app setting and no deploy. `GET /health` reports `generation: paused`, `GET /api/me` carries `generationPaused` for the UI, and a `[startup]` log line states it. `functions/generationPause.js` explains the three layers:

- **The choke point in `generateQuestion.js` sits above the function's `try`.** Its `finally` records AI usage, so a guard inside the `try` would log spend for a paused tick.
- **Each generation cron checks the pause above its `isRunning` latch.** Below it, a paused tick leaves the latch set and later runs never start.
- **`routes/newQuestion.js` answers 503** so the UI can say so.
- **`routes/newTopic.js` (`POST /api/topics/chatgpt`) answers 503 before any paid call,** and the Study page hides its Add Topic form while paused.
- **Parsing fails safe.** `false`/`0`/`no`/`off`/empty resume; any other set value pauses. An absent variable is handled before that list: do not fold the two branches together (`generationPause.test.js` holds the line).
- **Study's Replace button deletes before it generates,** so it is hidden while paused and its handler refuses as well. Keep both.
- **`backend/.env` is not deployed.** Setting the variable there affects a local server only; production reads the app setting. Set it locally as well, so a local server registers its crons paused.

### Capping the scheduled jobs: `SCHEDULED_GENERATION_DAILY_CAP`

How many generation calls the four scheduled jobs may make per UTC day, all together (a call that creates no question still counts). Read at call time, like the pause; parsed in `functions/scheduledGenerationCap.js`, counted and enforced in `functions/scheduledGenerationCount.js`. `GET /health` reports it as `scheduledDailyCap` (a number, or `null` for no cap) and a `[startup]` log line states it.

- **Unset or empty means no cap. A whole number is the cap; `0` stops the scheduled jobs. Any other set value is treated as `0` with a warning,** never as no cap. An absent variable is handled before any `String()` call (`scheduledGenerationCap.test.js` holds the line).
- **It covers the scheduled jobs only.** A user's Generate request passes no scheduled `source`, so the cap never sees it; its limiter and `checkQuota` bound it.
- **The count is today's `ai_usage` rows whose endpoint is a scheduled `source`** (`SCHEDULED_SOURCES`). Each scheduled call writes exactly one, whatever number of questions it stores, so the cap counts calls and a call that creates nothing still uses its slot, and a question soft-deleted later still counts. The `questions` table records no creation time or origin, which is why the count reads `ai_usage`. A new scheduled job must be added to `SCHEDULED_SOURCES`.
- **The day is midnight UTC by the database clock,** the same clock as `ai_usage.created_at`.
- **Each job checks the cap after the pause and above its `isRunning` latch,** for the same reason as the pause guard.
- **`generateQuestion` claims the slot above its `try`.** In one transaction holding an advisory lock, it counts and inserts the call's `ai_usage` row, and the `finally` then only fills in the duration. The lock is what stops two jobs that fire together (the daily job and the deficit job both run at 00:00) from both taking the last slot; the job's own check is only an early exit. A refused call throws `ScheduledCapReachedError`, which each job logs as a skip. The transaction sets `lock_timeout = '10s'`; a lock wait that times out is rolled back and thrown as `ScheduledSlotBusyError` (a kind of `ScheduledCapReachedError`), which each job skips with a `console.warn` through `logScheduledSkip`.
- **Call `listenForClientErrors(client, label)` (`functions/clientErrorListener.js`) right after every `pool.connect()` and call the function it returns before `client.release()`.** The cap claim, question delete and topic merge do. Test doubles for a checked-out client need `on` and `removeListener`.

### Soft-deleted questions

`validityCheck` and the admin check-validity route both ask `functions/reviewQuestion.js`. On a failing score each sets `questions.deleted_at` and keeps the original text in a `question_validity` feedback row. Neither touches `user_answers`.

- **Every read that serves or counts questions filters on `deleted_at IS NULL`:** the study loop, the generation crons and their admin report (in the `LEFT JOIN … ON` clause, so a topic with no live questions still appears), dedup, the daily question, the admin lists, and `validityCheck`'s own candidate query.
- **`routes/profile.js` and the admin activity feed deliberately do not filter,** so a user's history and streak are unchanged when a question is withdrawn. Do not add the filter there.

### Subtopics: questions shared between topics

A subtopic is subject matter more than one topic covers. `subtopics` is one global list, `topic_subtopics` links a topic to the subtopics it covers, and a question carries at most one (`questions.subtopic_id`).

- **A question with a subtopic is served by every topic linked to that subtopic; a question without one is served by its own `topic_id`.** `topic_id` stays as the record of where a question was generated. A tagged question whose subtopic no topic links to is served nowhere.
- **The `topic_questions` view is the one definition of "the questions a topic serves".** Anything that lists or counts a topic's questions joins it and never matches `questions.topic_id` itself: the study query, the profile figures, the three gap-filling jobs, the admin deficit report and topic list, the lab guide lookup. For a count use `TOPIC_LIVE_QUESTIONS_JOIN_SQL` and `TOPIC_LIVE_QUESTION_COUNT_SQL` from `functions/topicTarget.js`; `topicTarget.test.js` fails a reader that goes around the view.
- **The view returns soft-deleted questions too, with `deleted_at`,** because readers differ on purpose (see the section above). Each reader keeps its own filter.
- **`topic_subtopics.max_questions` caps how many live questions one link serves,** the questions generated for that topic first, then the lowest question ids; NULL is no cap. Soft-deleted questions are outside the cap and always returned.
- **A link that belongs to a soft-deleted topic serves nothing,** so soft-deleting a topic needs no clean-up of its links. A subtopic that still has questions cannot be deleted (`ON DELETE RESTRICT`): move or untag them first.
- **The lab guide identifies a question by its id** (`questionId` in the request), and the topic in the request must serve that question or be the question's own topic. The guide is written from the stored answer, not the one in the request. A request without the id, from a page loaded before the id was sent, is still matched by topic and answer.
- **Profile figures are per (topic, question).** One answer to a shared question counts under each topic that serves it, so `DISTINCT ON` and window partitions there include `topic_id`. `shared_answered` on a profile topic is how many of its answered questions were generated for another topic.
- **A topic with linked subtopics generates for the emptiest one** (`functions/subtopicForGeneration.js`): fewest live questions first, leaving out a link already at its `max_questions`. The new question is stored with that subtopic, the model is told the subtopic (`prompts/NewQuestionSubtopicFocus.txt`), and the questions it is shown and checked against are the subtopic's, whichever topic made them, plus the topic's own untagged ones. With no linked subtopic, or all of them at their cap, the topic generates for itself exactly as before. This applies to the scheduled jobs and a user's request alike; the pause, the daily cap and the usage accounting in `generateQuestion` are untouched. Tests: `functions/generateQuestionSubtopic.db.test.js`.
- **Still by `topic_id`, on purpose:** Study Everything, the daily question, the validity check, the admin question list and activity feed (each names a question's own topic), and the duplicate check in `generateQuestion` for a topic that has no linked subtopic with room.
- **The view and its readers are tested against PostgreSQL, not a fake pool:** `routes/sharedQuestions.db.test.js`. A fake pool runs no SQL, and here the SQL is the subject. See "Tests that need a database" below. To change the view or a reader, also compare every affected endpoint before and after with no question tagged; the answers must not change.

### `topics.expected_exam_questions`

How many questions the real exam asks on the topic. The bank targets twice that. A topic with no exam is stored as `50`, never `0`. `0` is a retired marker: `generateLowestCountQuestion.js` treats it as 50, and adding `WHERE expected_exam_questions > 0` anywhere changes nothing, because the deficit arithmetic already excludes the row. There is no way to mute a topic; add a column if one is wanted.

### Rate limiting

Limiters are keyed per signed-in user. The AI limiters are in `middleware/aiLimiters.js`, feedback in `middleware/feedbackLimiter.js`, checkout and portal in `middleware/stripeLimiters.js`; `middleware/checkQuota.js` adds a daily count per user on the generation routes.

- **A limiter lives in `middleware/`, never inline in `server.js`.** `server.js` listens on require, so nothing defined in it can be imported by a test, and express-rate-limit reports a bad configuration with `console.error` and keeps serving.
- **A limiter is proven only by a test that receives a 429** (`aiLimiters.test.js`, `feedbackLimiter.test.js`). "The server booted" proves nothing.
- **Test the wiring too:** lift the literal mount line out of `server.js` at run time and run it against `app.listen(0)`, so removing the limiter from `server.js` fails the test. Run the negative half and confirm it fails.
- **The two admin limiters and the two Stripe ones are plain `rateLimit()` and keep every admitted hit,** because their outside call happens before the response. The others use `chargeUnlessFailed`, which gives a hit back only for a response of 400 or more answered before any paid call. Do not fold them together.
- **`checkQuota` counts and records a use in one transaction on its own client,** holding a per-user advisory lock (`pg_advisory_xact_lock(4129, users.id)`) from before the count to the commit. The lock is its own statement before the count, because a statement's snapshot is taken when it starts. Run nothing slow and take no second connection while it is held. An admin has no limit, so an admin's use is a plain insert.
- **A lock wait ends after `lock_timeout` (2 s) and is answered 503 with `code: 'quota_busy'`,** with nothing recorded. A waiting request holds one of the app pool's connections, so keep this below the pool's `connectionTimeoutMillis`.
- **Each kind of advisory lock has its own first key:** 4127 the scheduled cap, 4128 the Stripe webhook, 4129 the daily quota, 4131 the free question limit. A new one takes an unused number and is added here.
- **Tests for the quota transaction:** `middleware/checkQuota.db.test.js` on PostgreSQL, and `checkQuota.test.js` on a fake pool that models the lock. A fake pool behind `checkQuota` in any other test needs a `connect`: use `quotaConnect` from `middleware/quotaClient.testutil.js`.
- **`adminWriteLimiter` is applied inline on the one route it covers,** because a prefix mount would also cover the list route. `checkoutLimiter` and `portalLimiter` are inline on their routes too.

### Subscriptions: Stripe's webhook and `isSubscribed`

Stripe tells the app about subscriptions through `POST /api/stripe/webhook` (`routes/stripeWebhook.js`); the app asks whether a user pays through `isSubscribed(pool, userId)` (`functions/stripeSubscriptions.js`), which is also what `GET /api/me` reports as `plan: 'subscribed' | 'free'`. Gate paid features on `isSubscribed`, never on a status read straight from the tables, and never on that field.

- **`GET /api/me` answers `plan: null` when the plan lookup alone fails,** with roles, `generationPaused` and `timeZone` as usual and one fixed log line (`routes/me.js`, `planOf`), because the UI's admin controls and pause state come from the same answer. A failed roles or user read still answers 500. `routes/me.test.js` holds both.
- **The webhook is mounted in `server.js` before `express.json()` and before auth,** because its signature covers the raw body and Stripe sends no token. `routes/stripeWebhook.test.js` runs `server.js`'s own lines to hold that order; do not move `express.json()` above it.
- **With `STRIPE_SECRET_KEY` or `STRIPE_WEBHOOK_SECRET` unset the webhook answers 503 and the stored state stops changing.** `isSubscribed` still reads the stored rows, so a stored subscriber keeps the plan until the stored period end or the stored `cancel_at`, whichever comes first, and no renewal, cancellation or failed payment is recorded meanwhile. Both settings are read at call time (`functions/stripeClient.js`). They, the request body and a Stripe error's message are never logged; a refused request logs one fixed line, and a Stripe error is logged with `describeStripeError`.
- **An event stores the subscription as fetched from Stripe, never its payload,** in one transaction that also records the event id in `stripe_events` and holds a per-subscription advisory lock (`pg_advisory_xact_lock(4128, hashtext(id))`) from before the fetch to the commit. A redelivered event changes nothing, and of two events for one subscription the later fetch is the one stored. An event's `created` is not used for ordering.
- **An event holds a database connection from `BEGIN` to `COMMIT`, fetch included, so three bounds keep that short.** `applyStripeEvent` stops waiting for Stripe after `STRIPE_FETCH_DEADLINE_MS` (5 s) whatever the network does, and the event fails and rolls back. The client uses the SDK's fetch HTTP client (`Stripe.createFetchHttpClient()`), whose 5 s timeout covers the whole request and aborts it, with no retries; the SDK's default Node client times out only on inactivity, which is no bound on a request. A lock wait ends after `lock_timeout` (10 s). Each ending answers 500, and Stripe delivers the event again.
- **The webhook has its own pool of two connections** (`functions/stripeWebhookPool.js`), built by `server.js` with the app pool's settings, on the first event that passes the signature check, so an event no longer holds one of the app's database connections while it waits on Stripe. An event that finds both in use waits up to `connectionTimeoutMillis` (5 s) and is otherwise answered 500. A server without the Stripe settings never builds it. This adds at most two connections to the server's count.
- **A subscription is matched to a user by its own metadata,** our `users.id` in `metadata.user_id`, which the checkout must set. Without that metadata, only a subscription already stored is matched, to its stored user. A Checkout Session's `client_reference_id` is a cross-check on that one event: when present it must name the same user, or that event writes nothing and is logged. It never matches a subscription on its own, and it does not stop the subscription's other events, which carry no session reference, from being applied to the metadata's user. A stored subscription is never moved to another user. A reference to a user whose record does not exist yet answers 500 so Stripe retries; an event that cannot be matched, or whose references disagree, answers 200, is logged and writes nothing.
- **`stripe_subscriptions` has one row per Stripe subscription,** not per user, and its `user_id` foreign key is `ON DELETE RESTRICT`: a user who holds a subscription row cannot be deleted. `current_period_end` is the latest of the subscription's items (the API versions used here carry the period on items). `cancel_at` is stored as well as `cancel_at_period_end`, because a cancellation in flexible billing mode sets only `cancel_at`.
- **The client pins the API version the installed SDK was built for** (`STRIPE_API_VERSION`); `functions/stripeClient.test.js` fails when an SDK upgrade changes it, so the fields read are checked against Stripe's changelog before the pin moves.
- **Tests replace the SDK with `routes/stripeWebhook.testutil.js`'s stand-in,** installed before the router is required; it keeps the SDK's own signature helpers. The SQL is tested in `routes/stripeWebhook.db.test.js`, including three tests that commit rows to get real concurrent connections: two events for one subscription, a lock wait that times out, and a burst of events whose fetch is slow while the app's pool is queried.
- **`POST /api/stripe/checkout` and `POST /api/stripe/portal` (`routes/stripeBilling.js`) answer `{ url }`, and the browser navigates there.** A created session is not a subscription; only the webhook records one. Settings: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_ANNUAL` and `FRONTEND_URL`, read on every call; a missing one answers 503. The route file lists every other answer.
- **What a session holds comes from the token and the server's settings, never from the request.** The body only names a plan. The user reference goes in both `subscription_data.metadata.user_id` and `client_reference_id`, because the webhook matches by the first and checks the second against it. Subscriptions are created only through this route.
- **The checkout uses Managed Payments (Stripe is the merchant of record), which refuses the session parameters it controls itself,** such as `automatic_tax`, `payment_method_types` and `invoice_creation`. Check [Stripe's list](https://docs.stripe.com/payments/managed-payments/update-checkout) before adding a parameter to `functions/stripeCheckout.js`; the tests replace Stripe and would not notice.
- **A checkout attempt is identical parameters within one 5-minute clock window,** and its idempotency key is a hash of the two, so a retry gets the session already created. Stripe repeats a key's first answer, a stored 500 or a finished session included, so keep the window short.
- **Each checkout makes a new Stripe customer,** so a user who subscribed again has several. `stripeCustomerOf` picks the one whose subscription is in an entitled status (`ENTITLED_STATUSES`, as `isSubscribed` uses), then one that has not ended, then the latest period.
- **Both routes are limited per user with plain `rateLimit()` (`middleware/stripeLimiters.js`), applied inline on each route in `routes/stripeBilling.js`,** so every admitted request counts and the limit bounds the calls to Stripe. Each has its own bucket, so a used-up checkout never blocks the portal, where a subscription is cancelled.

### Pricing, upgrade and subscription screens (frontend)

- **`frontend/src/api/subscription.js` is the only file that knows the paywall's API:** field names, statuses, error codes and the message for each. Prices and the fallback limit are in `src/constants/pricing.js`; the limit shown to a signed-in user comes from `/api/me`.
- **Nothing shows unless `paywall.enabled` is `true`** in `GET /api/me`. A missing field means off, and `null` means the lookup failed. With it off, the navigation and Study must look and behave as if these screens did not exist, and `/pricing` and `/subscription/*` go to the home page. A failed lookup hides everything too, except the success page, which stays: it must not hide the result of a payment.
- **A signed-out visitor cannot read `/api/me`, so `/pricing` reads `paywall: 'on' | 'off'` from the public `GET /health`.** A response without that field, or none within 5 seconds, counts as off.
- **Check a question route's response with `readDailyLimit(res)` before treating it as failed.** 402 is the daily limit and shows `UpgradePrompt`, not an error.
- **For a user with a limit, Study fetches nothing ahead:** Next Question asks the server for the next one, because the server counts a question when it sends it. An unlimited user keeps the prefetch.
- **A limited user's question list is one question, which can be one already sent today;** the server sends that again without counting it. Show no topic total or readiness figure from it. The count on the page ("3 of 5 used today") is the server's `served` from `/api/me`, read again after each answer from a question route.
- **Offer Generate to a limited user only while `isAllowanceSpent(paywall)` is false:** the call is paid, and the question it makes could not be sent. Study offers it when the topic has nothing new for them today: the server sent an empty list, or a question they had already answered this UTC day.
- **Never treat arriving at `/subscription/success` as payment.** Only `plan: 'subscribed'` from `/api/me` confirms it.
- **Open a Stripe page only through `useStripeRedirect`,** which navigates on a 200 with an https `url` and otherwise returns a message. There is no Stripe SDK in the frontend.

### The free daily question limit: `PAYWALL_ENABLED`

While it is on, a free user is served 5 different questions per UTC day (`functions/freeQuestionLimit.js`). Off by default, and read at call time; only `true`/`1`/`yes`/`on` switches it on (`functions/paywallSwitch.js`). While it is off nothing is limited, counted or written. `GET /health` reports `paywall: on|off`, `GET /api/me` carries `paywall`, and a `[startup]` log line states it.

- **A route that sends a signed-in user a question with its answer goes through `topicQuestions` or `randomQuestions` in `routes/questions.js`,** or claims with `claimQuestion` itself and sends only the question it returns. The public daily question is not counted.
- **A study route sends a limited user a list of at most one question, and it counts when it is sent,** because it carries its answer.
- **A question already served that UTC day is served again without counting again,** so a reload returns the same question. `claimQuestion` chooses among the questions the route could send, in this order: one served today that the user has not answered today; while the day has room, the first in study order not served today, which is the only case that counts; one served today, the one whose last answer is the longest ago. An answer's day is the UTC date of `answered_at`.
- **402 `{ error: 'daily_limit_reached', limit, served, resetsAt }` is answered only when the limit is reached and nothing the route could send was served today;** otherwise 200 with the question, or with an empty list when the route has none to send and the limit is not reached. The user's Generate route answers the same 402 before its paid call when nothing is left today. It answers a stored question with `{ success: true }`, and the page reads the question from a study route.
- **`POST /api/labguides/chatgpt` gives a limited user a guide only for a question in their `daily_question_serves` rows for that UTC day** (`servedToday`), and otherwise answers the same 402, before the stored guide is sent or a model call is made. Its `served` can be below `limit`. A request without `questionId` is matched among the served questions only. Asking for a guide records nothing.
- **`claimQuestion` chooses, counts and inserts in one transaction under a per-user advisory lock** (first key 4131), so requests that arrive together are sent the same question. The lock is its own statement, before the count. A lock wait ends after 2 s and the route answers 500.
- **No limit for `admin` and `beta_tester` (`user_roles`) and for `isSubscribed`.** If that lookup fails, the route answers 500: neither a 402 to someone who may be paying nor an unlimited list.
- **`daily_question_serves` has one row per user, UTC date and question.** `question_id` has no foreign key on purpose: deleting a question leaves the day's count alone.
- **`paywall` in `GET /api/me` is for display,** and is `null` when only its lookup fails, like `plan`.
- **Tests:** `routes/freeQuestionLimit.db.test.js`. Its `setDatabaseClock` puts a `now()` of its own ahead of the built-in on the `search_path`, which is how a test sets the database clock for SQL that calls `NOW()`.

### Feedback is also the admin alert queue

Users post `suggestion`, `bug` or `general` through `POST /api/feedback`. Every other `type` (`question_flag`, `question_validity`, `video_rating`, `topic_validation`, `new_topic`) is written by the server and never through that route, which is why the route accepts only the three user types.

**Any handler that calls a string method on a request field checks it with `typeof` first, before the `try`.**

### Request paths

A request whose path has an empty segment (two slashes in a row anywhere in it, the query string excluded) is answered 404 `{ error: 'Not found.' }` by `middleware/refuseEmptyPathSegment.js`.

- **It is the first thing `server.js` registers;** nothing is mounted above it. `middleware/refuseEmptyPathSegment.test.js` runs `server.js`'s own text and holds that.
- **One trailing slash and an encoded slash (`%2F`) are not empty segments** and are left to Express.
- **A client never builds a URL with an empty segment:** check that an id or name is set before putting it in a path.

### Errors in route handlers

An error a handler throws or rejects, before or after an `await`, ends in `middleware/errorHandler.js`, the last middleware in `server.js`: it is logged and answered as JSON, and the process keeps serving.

- **`server.js` requires `express-async-errors` straight after Express.** Express 4 ignores the promise an async handler returns; the package passes its rejection to `next(err)`. It wraps each handler as it is registered, so it must load before any route or router is created. Express 5 does this itself; drop the require when upgrading.
- **The answer is a 500 with a generic body,** except a 4xx error marked `expose` (`express.json()` on a body it cannot parse), which keeps its status. An error carrying an upstream API's status (401, 429) is still a 500.
- **Token errors still get their 401 from the handler just above it.** Keep `errorHandler` last.
- **The `uncaughtException` and `unhandledRejection` handlers stay** as the last resort for errors outside a request.
- `middleware/errorHandler.test.js` runs `server.js`'s own lines in a child process next to routes that throw.

## The database

**There is no staging database. Treat every migration as a production change.**

- **Nothing runs migrations on deploy or at startup.** Apply a migration to production first, then merge the code that reads it. `schema-drift` enforces the order.
- **`npm run migrate` applies everything pending.** Compare `backend/migrations/` with the applied list from `GET /ready` before running it, and never run it to test a connection.
- **Schema changes go through `node-pg-migrate` only.**
- **The app and the migration tool read different settings:** the app's pool uses `DB_USER`, `DB_HOST`, `DB_NAME`, `DB_PASSWORD`; `node-pg-migrate` uses `DATABASE_URL`.
- **Verify a deploy with `GET /ready`, not `GET /health`.** `/ready` answers 503 and names the pending migrations when the build is ahead of the schema. `/health` reports the same in its body (`schema: ok|drift|unknown`) and stays 200 by design, because the host probes it; `functions/schemaDriftRoutes.test.js` pins that. Never make `/health` answer 503 for drift or for a paused generator.

### `user_answers` counts attempts, not questions

There is no unique constraint on `(user_id, question_id)`, and the study loop serves failures again.

- **Accuracy and question counts use first attempts only:** `DISTINCT ON (question_id) … ORDER BY question_id, created_at`. A plain `COUNT(*)` over-counts the questions a user got wrong.
- **The one exception is the Profile "Recall accuracy" tile,** which is attempt-weighted on purpose and named to say so.
- **Confidence is each question's latest state,** not its first attempt: the latest rating, or 0 once the question has been answered wrong since, until it is rated again. Accuracy asks whether you knew it the first time, confidence asks how well you know it now. An unrated right answer changes nothing. `functions/latestConfidence.js` is the one definition; the profile totals, the history chart and `last_confidence` in both study queries use it. The chart sums each question's daily changes, so it falls when a question lapses or is rated lower. Tests: `routes/latestConfidence.db.test.js`.

### Study order is spaced repetition

Each `(user, question)` has a row in `user_question_srs`. Both study queries in `routes/questions.js` serve due questions first; a missing row means due now. `functions/srs.js` schedules on every answer and rating: wrong is due now, Low 1 day, Medium 3, High 7 then doubling to a cap of 180. Scheduling is best-effort, so a failure there never fails a recorded answer. Order comes from `next_review_at`; the displayed confidence (`last_confidence`) plays no part in it. Ties are broken by `best_confidence`, the highest rating ever given, which is not returned.

### Profile days are the user's local days

`users.time_zone` holds the IANA zone name the browser reports. `GET /api/me` returns it (`timeZone`, null until saved), and `RolesContext` sends the browser's zone to `PUT /api/me/time-zone` when the two differ.

- **Every day on the Profile page is a day in that zone:** study days, today's confidence, the streak, and the history chart's window and daily buckets, all through `localDate()` and `LOCAL_TODAY` in `routes/profile.js`. A user with no saved zone has UTC days. Past answers are counted in the user's current zone.
- **`answered_at` is a timestamp without time zone holding UTC,** so it is read `AT TIME ZONE 'UTC'` before it is converted to the user's zone. Never use `CURRENT_DATE` or `DATE(answered_at)` on the Profile page; both follow the session's zone, not the user's.
- **The route stores only a name listed in `pg_timezone_names`** (`functions/timeZoneNames.js`), so every stored name is a real zone and daylight saving comes from the database. The list is read once per process, because reading it opens every zone file.
- **`CET`, `EET`, `MET` and `WET` are listed but refused.** `AT TIME ZONE` reads a name as an abbreviation before it looks for a zone, and these four are also fixed-offset abbreviations, so stored they would lose daylight saving. `functions/timeZoneNames.db.test.js` compares every listed name both ways and fails if that set changes. Which names a server lists depends on its time zone files: CI's Debian 13 image does not list these four (Debian moved them, with other old names, to the optional `tzdata-legacy` package), so a test about them must compare with what the server lists.
- **Everything else stays on UTC days on purpose:** `checkQuota`'s daily count, the scheduled daily cap, admin costs and goal reminders.
- **A test fixture writes `answered_at` as UTC wall time** (`NOW() AT TIME ZONE 'UTC'`, or an explicit UTC value). A bare `NOW()` stores the session zone's wall time, which fails on a database whose zone is not UTC whenever its date differs from UTC's.
- Tests: `routes/profileLocalDays.db.test.js`, which runs under a session zone far from UTC so a query that falls back on the session's zone fails.

### Testing without a database

- **To run shipped SQL,** shadow the real tables with same-named CTEs over a `VALUES` list and run the query text unchanged.
- **To test middleware,** copy its configuration out of `server.js`, `app.listen(0)`, and send real HTTP.
- **Make a fake pool hold state when the guard is inside the SQL.** A pool that only records queries lets `assert.match(text, /COALESCE/)` pass for a query that does the wrong thing. Have it interpret the `SET` forms the code ships and throw on anything else (`fetchYoutubeCache.test.js` is the example).
- **Tests that need a database are named `*.db.test.js` and use `functions/testDatabase.testutil.js`.** They read `TEST_DATABASE_URL`, which must be on the same machine, and run inside a transaction that is rolled back. CI starts a PostgreSQL service, applies every migration to it and sets `REQUIRE_DATABASE_TESTS`, so there they cannot be skipped; locally they are skipped unless you point the variable at a throwaway database with `backend/migrations/` applied (run the migration tool from a folder with no `.env`). Never point it at production: the helper refuses a host that is not this machine, and any parameters after `?`. Use one when the thing under test is the SQL itself (a view, a join, a window).
- **Delete each guard in turn and watch the right test fail.** A guard no test can tell apart from its absence is removed, not kept.
- **Install a stub before requiring the router.** `routes/questions.js` binds its helpers at require time, so a stub put in `require.cache` afterwards is never called and the test passes against the real thing.

## Design intent

**Free-text answers are permanent.** `FreeTextAnswerForm.js` → `/api/compute-similarity` is the core of the product, not a fallback behind multiple choice.

## Environment variables

Frontend (`frontend/.env`): `REACT_APP_API_URL`, `REACT_APP_REDIRECT_URI`. Backend: see `backend/.env.example`.

## Conventions

- **File names:** PascalCase for React components, camelCase for backend routes and functions.
- **Windows renames:** the disk is case-insensitive. Rename in two steps for a case-only change (`mv Old.js _tmp.js && mv _tmp.js old.js`), and confirm a new file exists on disk before deleting the one it replaces.

## The board

Issues live on the private repo and appear on the CertDrill board ([Project 1](https://github.com/users/kindyj/projects/1)) by the board's own auto-add rule. When you pick up an issue, move its card to **In progress**; when you open the pull request, move it to **In review**. The board sets **Done** itself. Moving *Backlog → Ready* is Josh's call.

Leave branches starting `manager/` alone, and issues labelled `in progress`.
