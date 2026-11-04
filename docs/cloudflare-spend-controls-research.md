# Cloudflare spend controls research

## API availability

**Eligibility is documented.** Cloudflare's official schema marks Spend Policies operations `x-stability: beta` and `x-fern-availability: beta`. `components.responses.billing-spend-policies_not_found` explicitly assigns 404/code1003 to both missing/deleted policies and accounts not allowlisted, with identical response bodies. `billing-spend-policies_forbidden` instead assigns 403/code1002 to missing `#billing:read`/`#billing:edit` permissions or an authenticated-account/path mismatch. Billing authorization and beta eligibility are separate requirements. [Pinned official schema][schema]

No official self-service enrollment link, dashboard toggle, enrollment endpoint, or application procedure was found in the reviewed CRUD docs, schema, or targeted official-domain searches. This establishes a documentation gap only; it does not establish that enrollment is impossible, enterprise-only, or unavailable through Cloudflare. Beta metadata and the allowlist error do not specify qualification criteria, timing, or a public access SLA.

## Lifecycle and scope

All paths below are under `/accounts/{account_id}/billing/spend-policies`; the path uses the account tag, while response `account_id` is an internal numeric ID.

| Operation | Contract |
| --- | --- |
| POST collection | Creates policy; 201 with `result`, `version` initially 1, and ETag. Required inputs: name, product_id, enabled, positive integer threshold_cents, action. Unknown fields rejected. One enabled `usage_block` per account/product; duplicate yields 409/code1009. Notification policies require a bare notification_email. [Create][create] |
| GET collection | Returns all nondeleted policies, including disabled policies, ordered by name/id; no pagination. Accessible account without policies returns an empty result array. [List][list] |
| GET item | Returns configuration and current version/ETag. [Get][get] |
| PUT item | Full replacement using create fields; no PATCH. `If-Match` must contain the current positive integer version, bare or quoted; weak ETags and `*` rejected. Success increments version. Stale version: 412/code1008; missing/invalid header: 428/code1007. [Update][update], [schema][schema] |
| DELETE item | Requires current `If-Match`; soft-deletes and disables, removing the policy from list/get/per-policy audit. Account activity retains immutable revisions, including deleted policies. [Delete][delete], [schema][schema] |

Only `workers` and `durable_objects` are valid products, with separate balances. Scope is account/product, not Worker, namespace, project, hostname, or bucket. `notification` sends email; `usage_block` blocks further product usage through billing-period end. Raising the threshold **above** current balance, disabling, or deleting lifts the block early. Configuration changes can cause reevaluation. [Create][create], [schema][schema]

List/get `current_state` is optional and read-only; absence means unavailable, not safe. Balances are asynchronous estimates. `status=limit_reached` describes threshold evaluation, not confirmed edge enforcement. Inspect separate enforcement desired state, delivery status, and desired/applied generations. Even `succeeded` with equal generations means delivery completed, not an EWC enforcement readback. Pending/retry delivery may lag cycle rollover. `evaluated_at` is evaluation time, not latest usage-event time. [Get][get], [schema][schema]

At rollover the current product subscription cycle changes; configured enabled/version/ETag and audit history do not reset. Each product's cycle is resolved independently. Block expiry is billing-period end; policy remains configured for later periods. `no_current_period` and `unavailable` never establish zero spend. No documented maximum estimation/enforcement delay or invoice overshoot bound was found. [List][list], [schema][schema]

R2/TURN are outside the supported product enum. A usage block is not subscription cancellation: Workers Paid has a $5/account monthly minimum. Do not promise a $10 total invoice or cancellation of fixed fees. The reviewed Spend Policies contract does **not** precisely define inclusion of plan fees, credits, or every billing line item in `balance_cents`; claiming those are excluded from the *balance calculation* exceeds evidence. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [schema][schema]

## Infrastructure audit: findings only

Reviewed `infra/budget.tf`, `infra/versions.tf`, `infra/variables.tf`, dependency lock, and ingress declarations in `infra/main.tf`; did not read state, plans, production tfvars, or credentials.

- **Contract alignment:** payload/product validation and result selectors match. Locked `magodo/restful` is 0.25.2. Defaults are POST create, PUT update, DELETE delete; read_path becomes resource ID, reused for update/delete. `$(body.version)` expands selected response output, so current bare integer If-Match is valid. Full PUT sends configured body, not read-only output fields. Bearer authentication defaults correctly. Missing explicit update/delete paths or methods is **not** a defect. [Provider docs][provider], [provider configuration][provider-config], [source][provider-source]
- **404 ambiguity defect:** provider read unconditionally removes resource from state on HTTP404; delete treats HTTP404 as success, without checking error body. Loss of allowlist access can therefore masquerade as deletion and trigger attempted recreation, or falsely confirm deletion. Generic absence handling is incompatible with this API's gated 404 semantics. [Provider source lines 1129–1131 and 1701–1704][provider-source], [schema][schema]
- **Validation gaps:** nonempty policies do not require a nonempty billing token; generated policy name has no check for the API's trimmed 1–200-byte limit. API rejects invalid cases; these are avoidable late failures, not explanations established for the observed 404s. [Create][create], local variables/budget/provider config.
- **Operational gap:** configuration creation alone verifies neither eligibility nor applied enforcement. No readiness/enforcement verification is encoded. Version headers protect concurrent writes but a 412 still needs fresh read/replan; no automatic conflict reconciliation demonstrated.
- **Wording:** variable description says monthly; contract is the product's subscription billing period. README's former statement that eligibility was undocumented was false. Corrected here and in README; implementation unchanged.

## Feasible watchdog and remaining exposure

Design inference: an independently runnable watchdog could stop issuing upload URLs/TURN grants and remove or deny all app ingress. Cover both the custom domain and enabled workers.dev route; previews are explicitly disabled locally. Cloudflare documents separate routing surfaces, and disabling workers.dev alone does not disable preview/version/deployment URLs. An in-Worker rejection still invokes the Worker; an external control avoids dependence on the metered application remaining runnable. Neither architecture alone establishes an exact spend cap. [Routing](https://developers.cloudflare.com/workers/configuration/routing/), [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)

- **Issued R2 URLs:** direct S3-endpoint bearer grants, reusable until expiry; application ingress/CORS changes do not revoke them for arbitrary HTTP clients. No per-URL revoke endpoint found in R2 docs. Candidate emergency control: revoke/delete the dedicated signing API token, affecting every grant signed with it. Cloudflare documents account-token deletion; AWS's official S3 contract says revoked signing credentials invalidate presigned URLs. Applying that behavior to R2 is an inference requiring a controlled nonproduction test; no R2-specific propagation or in-flight cancellation guarantee found. R2 explicitly guarantees immediate parent-token revocation for its distinct *temporary credentials* feature; do not silently transfer that guarantee to existing presigned URLs. [R2 URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [delete account token](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/delete/), [AWS S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html), [R2 temporary credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/)
- **Issued TURN credentials:** record issued usernames and revoke each through `POST https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/{username}/revoke` using its TURN-key bearer; 204 confirms revocation. Stopping minting alone leaves existing credentials usable. Docs do not state revocation propagation or immediate existing-allocation teardown guarantees. For expiry, the FAQ explicitly says billing/analytics stop immediately and connection disconnect follows after a short delay. Do not assume deleting a TURN key has the same active-session semantics without evidence. [Credential lifecycle](https://developers.cloudflare.com/realtime/turn/generate-credentials/), [TURN FAQ](https://developers.cloudflare.com/realtime/turn/faq/)
- **Residual costs:** retained R2 objects continue storage charges; requests already admitted and active sockets/relay traffic require separate handling. Polling/analytics delay plus action delivery prevents a guaranteed invoice ceiling; TURN analytics are documented as appearing in 30 seconds. Preserve recordings deliberately rather than treating storage deletion as an automatic budget action. [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [TURN FAQ](https://developers.cloudflare.com/realtime/turn/faq/)

[schema]: https://github.com/cloudflare/api-schemas/blob/f2984f6a21626f19dcef21547e2775a8b114c31a/openapi.json
[create]: https://developers.cloudflare.com/api/resources/billing/subresources/spend_policies/methods/create/
[list]: https://developers.cloudflare.com/api/resources/billing/subresources/spend_policies/methods/list/
[get]: https://developers.cloudflare.com/api/resources/billing/subresources/spend_policies/methods/get/
[update]: https://developers.cloudflare.com/api/resources/billing/subresources/spend_policies/methods/update/
[delete]: https://developers.cloudflare.com/api/resources/billing/subresources/spend_policies/methods/delete/
[provider]: https://github.com/magodo/terraform-provider-restful/blob/v0.25.2/docs/resources/resource.md
[provider-config]: https://github.com/magodo/terraform-provider-restful/blob/v0.25.2/docs/index.md
[provider-source]: https://github.com/magodo/terraform-provider-restful/blob/v0.25.2/internal/provider/resource.go
