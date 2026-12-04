# Five lessons106–110 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans with the owner-approved restricted author/reviewer and trusted-controller delivery workflow. Workers do not create agents, Git writes or external network actions.

**Goal:** Complete exactly five runnable Vietnamese TypeScript lessons106–110, first106pushed before author107–110, five independently tested/reviewed PRs with exact-head CI and squash merge.

**Architecture:** Each lesson owns its protocol modules, three independent process/CLI entrypoints, and isolated real HTTP fixtures. The trusted controller alone handles metadata, Docker, Git/GitHub publication and final user-worktree reconciliation. No cross-lesson runtime dependencies.

**Tech Stack:** Node24.12+ <25 built-ins, strict TypeScript, pinned root dev packages, node:test, node:crypto ES256, node:sqlite for108/110 only.

**Spec:** docs/superpowers/specs/2026-12-01-lessons-106-110-design.md; owner approved on2026-12-02 via “chạy 5 bài đi” after receiving the reviewed document. Execution method and publication already authorized; no further plan-permission gate.

## Global Constraints

- Exactly106–110; original105 entries/lessons unchanged, installed controller cap110 and exact ID grammar; reject111/999/traversal/leading zeros.
- Node24.12+ branch24, no new dependencies, any, validation-bypassing casts, cloud or external credentials. Local generated demo keys/secrets only.
- Per lesson <=20files, <=100kB/file, <=250kB total; README.md/lesson.json/.mts only; manifest<=4entrypoints. All entry imports silent even invalid environment.
- HTTP/1.1 laboratory loopback only; separate raw header/body caps8192 each; UTF8 bodies, duplicate JSON/forms/headers and exact schemas; entire common spec contract is binding.
- One500ms monotonic budget through HTTP EOF;108uses200ms; no redirects/proxy/retry/decompression; max8outbound. Deadline wins at/after cutoff, abort/release on observable caller socket close/reset/error or shutdown; ambiguous TCP FIN preserves half-close and remains deadline-bounded.
- Incoming500ms body deadline, request-first pipelining, HEAD/detached/error paths and absolute-form authority rules as spec. Headerobs-text opaque; sensitive ASCII grammars strict.
- Token error OAuth exception table/cache headers/precedence and each lesson-specific table unchanged; no unvalidated dependency bytes forwarded.
- Root Docker360s, pertest15000ms, testconcurrency2, CPU/RAM/PID/isolation unchanged. Stop and inspect actual failures, no unilateral deadline increase.
- Preserve all15 user-owned changed/untracked files. Task-owned design/plan may enter106PR; no playground/package/tsconfig edits. No deletion of evidence/workspaces.

## Review Focus

1. Late result and early timer wakeup: clock-at-cutoff tests in each lesson and real split-body peer, cancel during second hop for109.
2. Wire ambiguities hidden by native parser: raw8192/8193/OWS/startline, duplicate headers, malformed Connection, first HEAD/Upgrade and later pipelined CONNECT; add to every lesson's fixture suite.
3. Credentials/identity and purpose confusion:107Basic is independent from DPoP key possession;109subject/actor/access types cannot substitute;106untrusted kid never selects network/file.
4. Durable state transitions under two handles:108revocation must not reappear;110decision/poll/consume restart and races use fresh SQL, no cached whole-state overwrite.
5. Test false positives/resource leaks: fixture callback exceptions and late socket/child errors must reject awaited teardown, original failure preserved, all sibling calls joined through actual close.

## Task1: Finite metadata110

**Files:** Modify automation/daily.py,tests/test_daily.py,curriculum.json,README.md,automation/README.md; add the approved spec and this plan. No other metadata/infrastructure.
**Interfaces:** next_lesson(root) and lesson_files(root,id) retain API; authorize100..110 with regex (?:[0-9]{2}|10[0-9]|110), curriculum length<=110; old105 objects byte-semantically identical.
- [ ] Write focused Python RED assertions: length110 accepted/tail validated/111 rejected,106+110manifest validation, select106 then110 thenNone; old100/101/105stillaccepted, malformedIDsrejected.
- [ ] Observe meaningful assertion RED against controller105, recorded outside Git.
- [ ] Change only cap/regex; append exact five spec-derived entries, each requirements string<=2000chars. Update finite counts/docs without changing Docker360 or resources.
- [ ] Run make guard-tests, cap/ID mutation checks, git diff --check; independent readonly metadata/spec/plan review must approve exact hashes before106publication.

## Task2: Lesson106 — JWT/JWKS và rollover có thứ tự

**Files:** Create lessons/106-jwt-jwks-validation/{contract.mts, transport.mts, keys.mts, jose.mts, rotation.mts, issuer.mts, resource.mts, run.mts,README.md,lesson.json,test/fixture.mts,test/lesson.test.mts}. No existing lesson edits.
**Interfaces:** rotation.mts exports transition(state: RotationState, action: RotationAction, nowSec: number): RotationState; jose.mts exports signAccess(claims: AccessClaims, key: KeyObject, kid: string): string and verifyAccess(token: string, jwks: unknown, nowSec: number): AccessClaims | undefined. Resource uses request-local verified JWKS only, no cache or unknown-kid retry.
- [ ] Write meaningful pure unit assertions FIRST: unit: publish before sign; retiring a key before max old exp fails. Assert publish-new exposes ['old','new'], sign-new cannot run on initial state, retire-old at exp-1 fails and at exp succeeds. JWT tests include literal audience/type, off-curve/private JWK, none/HS256, canonical segments and duplicate claims; signature verified over original bytes with JSON whitespace/order variation accepted.
- [ ] Export minimal skeleton only as needed; run node --test --test-name-pattern=unit: lessons/106-jwt-jwks-validation/test/lesson.test.mts and observe ASSERTION RED, not import/type errors.
- [ ] Implement the smallest complete protocol modules, exact claims/status tables and bounded resource lifecycle from the spec; run the same units GREEN.
- [ ] Author integration: independent issuer/resource/CLI success; both kids validate through rollout; TTL2 old retirement boundary via observed status; bad JWKS variants, no redirect visit, raw8192/8193, detached HEAD/pipelined CONNECT/Upgrade, shared500ms EOF, ninth outbound503, cancel/shutdown, entry imports silent even invalid env.
- [ ] Write original Vietnamese README: prerequisites including root npmci and Linux/Python/Make/prlimit/Docker for make test, exact commands/env, schema/status, demo crypto/HTTP limitations, data lifetime, uncertainty, tradeoffs/exercises/primary links. No real credentials.
- [ ] Restricted worker runs npm run typecheck and npm run test:unit; report permission-blocked checks accurately. No real listeners/network/Docker/Git writes in worker; stdout carries RED/GREEN evidence only.
- [ ] Trusted controller runs complete typecheck and actual focused tests on current Node, official24.12 and isolated Docker; records immutable hashes; independent readonly review must pass. Fix important issues with RED/GREEN before re-review.
- [ ] On sequential publication base run npm run check, make test, git diff --check; inspect exact diff/hash whitelist, native git commit/push once and gh PR, CI exact head succeeds, squash merge with Co-authored-by: OpenAI Codex <codex@openai.com>. For106push before later authors start; keep later publications sequential.

## Task3: Lesson107 — DPoP và ràng buộc quyền với proof key

**Files:** Create lessons/107-dpop-bound-access/{contract.mts, transport.mts, keys.mts, jose.mts, proof.mts, replay.mts, auth.mts, resource.mts, run.mts,README.md,lesson.json,test/fixture.mts,test/lesson.test.mts}. No existing lesson edits.
**Interfaces:** proof.mts exports thumbprint(jwk: unknown): string | undefined and verifyProof(raw: string, expected: ProofContext, nowSec: number): VerifiedProof | undefined; replay.mts exports ReplayTable.claim(thumbprint: string, jti: string, expiresSec: number, nowSec: number): replay | full | claimed. Auth authenticates confidential demo-client via generated Basic secret BEFORE grant/proof/admission; token form only grant_type.
- [ ] Write meaningful pure unit assertions FIRST: unit: proof thumbprint on fixed public P-256 key is an independent literal vector; replay same key/jti rejects, capacity16 never evicts live entry, expiry at iat+5 prunes. ValidationClock.observe(wallSec) retains a per-process maximum used by proof/token/replay; observe100 then105 then104 stays105, so the proof accepted at100 and pruned105 cannot replay after rollback. Assert wrong Basic fails before claiming proof; method/htu/ath/key mismatch, private JWK, future/stale proof rejected; access cnf.jkt must match proof key; correct signature/proof with wrong iss or resource aud returns401 invalid_token.
- [ ] Export minimal skeleton only as needed; run node --test --test-name-pattern=unit: lessons/107-dpop-bound-access/test/lesson.test.mts and observe ASSERTION RED, not import/type errors.
- [ ] Implement the smallest complete protocol modules, exact claims/status tables and bounded resource lifecycle from the spec; run the same units GREEN.
- [ ] Author integration: real auth/resource/CLI proof success; stolen access token with another client key401, replay racing requests one winner, missing/wrong client Basic401 with no proof consumption, rejected proof does not claim jti, full replay table503; all applicable raw/body/deadline/cancel/shutdown boundaries from common profile. Outbound admission is inapplicable: auth/resource are local and CLI calls sequentially; do not add fan-out. Replay-table capacity16 remains required.
- [ ] Write original Vietnamese README: prerequisites including root npmci and Linux/Python/Make/prlimit/Docker for make test, exact commands/env, schema/status, demo crypto/HTTP limitations, data lifetime, uncertainty, tradeoffs/exercises/primary links. No real credentials.
- [ ] Restricted worker runs npm run typecheck and npm run test:unit; report permission-blocked checks accurately. No real listeners/network/Docker/Git writes in worker; stdout carries RED/GREEN evidence only.
- [ ] Trusted controller runs complete typecheck and actual focused tests on current Node, official24.12 and isolated Docker; records immutable hashes; independent readonly review must pass. Fix important issues with RED/GREEN before re-review.
- [ ] On sequential publication base run npm run check, make test, git diff --check; inspect exact diff/hash whitelist, native git commit/push once and gh PR, CI exact head succeeds, squash merge with Co-authored-by: OpenAI Codex <codex@openai.com>. For106push before later authors start; keep later publications sequential.

## Task4: Lesson108 — Opaque token, durable revoke và bounded cache

**Files:** Create lessons/108-token-introspection-revocation/{contract.mts, transport.mts, keys.mts, store.mts, cache.mts, auth.mts, resource.mts, run.mts,README.md,lesson.json,test/fixture.mts,test/lesson.test.mts}. No existing lesson edits.
**Interfaces:** store.mts exports openStore(DatabaseSync, path, config) with issue(nowSec), revoke(tokenHash, clientId), introspect(tokenHash, nowSec), close; every mutation uses fresh SQL transaction. cache.mts exports usable(entry: CacheEntry, monoMs: number, wallSec: number): boolean; entry deadline is dispatchMono+200, never response time. Secrets are generated local Basic credentials with separate role bindings.
- [ ] Write meaningful pure unit assertions FIRST: unit: cache usable at199 and false at200/201; exp always checked live; rejected/slow/error reply never extends dispatch-based200ms. Store unit verifies SHA256-only records, revoke is absence after COMMIT and restart, wrong-role credential cannot revoke, two handles cannot resurrect a deleted row; issue prunes expiry and ninth issue with8 live returns503 busy without invalidating any of the8 tokens.
- [ ] Export minimal skeleton only as needed; run node --test --test-name-pattern=unit: lessons/108-token-introspection-revocation/test/lesson.test.mts and observe ASSERTION RED, not import/type errors.
- [ ] Implement the smallest complete protocol modules, exact claims/status tables and bounded resource lifecycle from the spec; run the same units GREEN.
- [ ] Author integration: real auth/resource/CLI, revoke unknown200 EMPTYbody, inactive exact {active:false}, positive cache then cutoff200 and durable restart, delayed introspection EOF cannot extend validity, expired cache plus dead AS fails closed, fake well-shaped wrong claims rejected; exact Basic/error/cache headers and full shared transport/cancel/limit tests.
- [ ] Write original Vietnamese README: prerequisites including root npmci and Linux/Python/Make/prlimit/Docker for make test, exact commands/env, schema/status, demo crypto/HTTP limitations, data lifetime, uncertainty, tradeoffs/exercises/primary links. No real credentials.
- [ ] Restricted worker runs npm run typecheck and npm run test:unit; report permission-blocked checks accurately. No real listeners/network/Docker/Git writes in worker; stdout carries RED/GREEN evidence only.
- [ ] Trusted controller runs complete typecheck and actual focused tests on current Node, official24.12 and isolated Docker; records immutable hashes; independent readonly review must pass. Fix important issues with RED/GREEN before re-review.
- [ ] On sequential publication base run npm run check, make test, git diff --check; inspect exact diff/hash whitelist, native git commit/push once and gh PR, CI exact head succeeds, squash merge with Co-authored-by: OpenAI Codex <codex@openai.com>. For106push before later authors start; keep later publications sequential.

## Task5: Lesson109 — Token exchange và giảm quyền khi delegation

**Files:** Create lessons/109-token-exchange-delegation/{contract.mts, transport.mts, keys.mts, jose.mts, policy.mts, sts.mts, front.mts, resource.mts,README.md,lesson.json,test/fixture.mts,test/lesson.test.mts}. No existing lesson edits.
**Interfaces:** policy.mts exports delegate(subject: SubjectClaims, actor: ActorClaims, request: ExchangeRequest, nowSec: number): AccessClaims; subject/actor/access have distinct validated typ and exact shapes. exp=min(now+30,subject.exp,actor.exp). STS parses exact OAuth form; front exchanges once then calls resource once within one500ms budget; front --run SUBJECT_FILE is CLI.
- [ ] Write meaningful pure unit assertions FIRST: unit: output sub remains demo-user and act.sub is front-service; scope read only; reject can_act/client/actor/audience mismatch, nested act and type confusion. Literal expiry clipping and equality-at-cutoff; bootstrap subject/actor300s exception only, access <=30. Valid STS OAuth rejection maps front502, not forwarded as success or flat envelope.
- [ ] Export minimal skeleton only as needed; run node --test --test-name-pattern=unit: lessons/109-token-exchange-delegation/test/lesson.test.mts and observe ASSERTION RED, not import/type errors.
- [ ] Implement the smallest complete protocol modules, exact claims/status tables and bounded resource lifecycle from the spec; run the same units GREEN.
- [ ] Author integration: STS/front/resource and CLI actualflow, subject alone rejected by resource, actor cannot impersonate subject, all invalid_scope/target/grant errors and a valid STS temporarily_unavailable peer fixture mapped502 (real STS has no outbound/admission cap); front own503 and budget504; no output token leak; strict peer status/media/JSON/bytes/EOF, no retry, cancellation/shutdown and readiness/import checks.
- [ ] Write original Vietnamese README: prerequisites including root npmci and Linux/Python/Make/prlimit/Docker for make test, exact commands/env, schema/status, demo crypto/HTTP limitations, data lifetime, uncertainty, tradeoffs/exercises/primary links. No real credentials.
- [ ] Restricted worker runs npm run typecheck and npm run test:unit; report permission-blocked checks accurately. No real listeners/network/Docker/Git writes in worker; stdout carries RED/GREEN evidence only.
- [ ] Trusted controller runs complete typecheck and actual focused tests on current Node, official24.12 and isolated Docker; records immutable hashes; independent readonly review must pass. Fix important issues with RED/GREEN before re-review.
- [ ] On sequential publication base run npm run check, make test, git diff --check; inspect exact diff/hash whitelist, native git commit/push once and gh PR, CI exact head succeeds, squash merge with Co-authored-by: OpenAI Codex <codex@openai.com>. For106push before later authors start; keep later publications sequential.

## Task6: Lesson110 — Device grant và durable polling schedule

**Files:** Create lessons/110-device-authorization/{contract.mts, transport.mts, keys.mts, jose.mts, grant.mts, store.mts, scheduler.mts, auth.mts, resource.mts, device.mts,README.md,lesson.json,test/fixture.mts,test/lesson.test.mts}. No existing lesson edits.
**Interfaces:** grant.mts exports decide(record: Grant, decision: approve | deny, wallMs: number): DecisionResult and poll(record: Grant, wallMs: number): PollResult. store.mts atomically applies these over fresh SQL rows with CAS and key/client identity metadata. scheduler.mts exports nextInterval(previousMs: number, outcome: pending | slow_down | timeout): number; device CLI overall12s/max5poll/500ms per RPC, waits cancellable monotonic timers.
- [ ] Write meaningful pure unit assertions FIRST: unit: at999 before initial next1000, poll is slow_down with interval6000 and next6999; at1000 pending schedules next2000; approved early also slows down without consume. Decision table idempotency/opposite/expired/consumed/unknown and error precedence exact. Persist epochms schedule across restart,16 total/8 unexpired pending-or-approved caps: after the first eight expire without poll/decision, ninth issuance succeeds while expired rows still count toward sixteen total. Commit failure cannot claim issued token. Client omitted interval=>5000, slow_down+5000, timeout doubles, terminal errors stop.
- [ ] Export minimal skeleton only as needed; run node --test --test-name-pattern=unit: lessons/110-device-authorization/test/lesson.test.mts and observe ASSERTION RED, not import/type errors.
- [ ] Implement the smallest complete protocol modules, exact claims/status tables and bounded resource lifecycle from the spec; run the same units GREEN.
- [ ] Author integration: actual auth/resource/device CLI with user-code approval via opt-in control, exactly one token for concurrent due approved poll, deny/expiry/restart/no code leak, no invalid decision mutates state, generated-key DB binding, early polling not bypassed, fixture server observes real wait and cancellation; all applicable raw/form/status/cache/header/byte/deadline ownership tests. Servers have no outbound and CLI is sequential, so ninth-outbound admission is inapplicable; keep durable store capacity tests. Keep every file within test15s; precise time math belongs to fake-clock units.
- [ ] Write original Vietnamese README: prerequisites including root npmci and Linux/Python/Make/prlimit/Docker for make test, exact commands/env, schema/status, demo crypto/HTTP limitations, data lifetime, uncertainty, tradeoffs/exercises/primary links. No real credentials.
- [ ] Restricted worker runs npm run typecheck and npm run test:unit; report permission-blocked checks accurately. No real listeners/network/Docker/Git writes in worker; stdout carries RED/GREEN evidence only.
- [ ] Trusted controller runs complete typecheck and actual focused tests on current Node, official24.12 and isolated Docker; records immutable hashes; independent readonly review must pass. Fix important issues with RED/GREEN before re-review.
- [ ] On sequential publication base run npm run check, make test, git diff --check; inspect exact diff/hash whitelist, native git commit/push once and gh PR, CI exact head succeeds, squash merge with Co-authored-by: OpenAI Codex <codex@openai.com>. For106push before later authors start; keep later publications sequential.

## Task7: Reconcile and verify delivery

**Files:** Only the original user checkout's main pointer/task documents and installed controller; preserve the user's15files via backup and three-way README merge. Evidence outside Git.
**Interfaces:** five publication records phase=merged with exact head/merge SHA; reviewed-files maps match committed blobs and final worktree; controller source differs only authorized cap/regex from previous install.
- [ ] Read all5PR states and exact SHA/CI records; no replay after uncertain write.
- [ ] Backup original user bytes, merge README three-way, move ONLYtask-owned untracked docs into retained backup to avoid published-path collision; git merge --ff-only --autostash main. Verify original user content and untracked set preserved.
- [ ] Fastforward canonical checkout and install exact tested controller atomically; next_lesson None at110, no111extension.
- [ ] Run npm run check, make test, git diff --check again in final original workspace including playground tests. Audit105oldlessons/curriculumobjects unchanged, only approved paths added, Codexcredit preserved, remote/local main equal.
- [ ] Release batch lock only after audit passes; report allfivePRlinks, verification and any actual caveat. Do not delete workspaces or ask whether to continue.
