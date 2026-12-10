# Slice 5.5: AuthBoundry delegation correction

Date: 2026-12-10. This report records what was wrong, what changed and where, and the evidence.
The architectural record is [ADR 0006, Correction 1](../adr/0006-capability-discovery-and-appport-adoption.md#correction-1-2026-12-10-the-authboundry-integration).

## Why

Slice 5 claimed AuthBoundry implemented AppPort's `DelegatedAuthorityVerifier` and was unavailable
for testing. Both claims were wrong. Testing a real local AuthBoundry (1.20.0, `@authboundry/local`)
with a real AppPort application found the following:

| Finding | Effect |
|---|---|
| With no `on_behalf_of`, AuthBoundry used "the first live delegation" any delegator had granted | An agent's own, unnamed calls were allowed once anyone granted it. The allow named no delegator and no grant. With two delegators, revoking one left the agent allowed |
| The AppPort authorizer never sent the invocation actor | A call could not say whose authority it relied on |
| The AppPort authorizer blocked `appport.manifest` | `AppPort.discover` failed unless the application exempted the built-ins |
| `@appport/core` 1.8.0 was both a dependency and a peer | Applications on 1.14.0 got a second, older copy. Only 1.13.0 and later pass the invocation context to authorizers |

## Ownership

- **AuthBoundry:** authority, delegation and authorization decisions. The fix is here.
- **AppPort:** invocation context, capability contracts and transport. No change was needed; 1.13.0 and later already carry the context.
- **Search:** discovery and evidence only. Search got documentation and an opt-in conformance test. It has no authorization code and no execution bridge.

## The rule (AuthBoundry, branch `claude/fervent-knuth-hipw8q`, 1.21.0, not released)

- **No `onBehalfOf`:** the caller's own authority (its own policy rules) only. No delegation is lent.
- **`onBehalfOf: person`:** only that person's delegation to the caller. The caller's own Allow
  rules do not answer; its Deny rules still win.
- **`delegation_id` / `grantRef`:** only with `onBehalfOf`. The decision is made from exactly that
  grant. A revoked, expired or replaced grant is refused, never answered by another grant of the same
  person.
- **Every delegated allow** names the delegator and the exact grant. The enforcer and the AppPort
  authorizer refuse one that does not.
- **Where it applies:** the check route, the boundary runtime (`authorize`, `authorize_resource`,
  `enforce`, with `x-on-behalf-of` naming the delegator), the mesh (`authorize*`, session
  contexts) and `createAuthBoundryAuthorizer`.
- **Runs** are decided from the delegation they were created under.
- **Genesis delegations** (`delegator: "system"`, bootstrap only) remain the operator's standing
  authority, when exactly one live genesis delegation covers the capability. Without this exception,
  AuthBoundry's own production bootstrap tests fail: the operator's Factory and `authority.*` powers
  are genesis delegations.

A successful AppPort call now answers four questions in the handler's context:

- who acted: `authorization.principal`;
- on whose behalf: `invocation.verified.actor`;
- under which grant: `invocation.verified.grantRef`;
- which decision allowed it: `authorizationDecision.decisionId`, AuthBoundry's evidence id.

## Evidence

All runs used Node 24, with the FeltDB environment variables that this container sets unset. Those
variables break one AuthBoundry bridge test on `main` too.

**Before the change.** Probes ran against published AuthBoundry 1.20.0 and `@authboundry/local`
0.1.1. An unnamed agent call was allowed once anyone had granted the agent. The allow carried no
`on_behalf_of` and no `delegation_id`, and it stayed allowed after one of two grants was revoked.
`AppPort.discover` failed on `appport.manifest`.

**AuthBoundry suites, after the change.**

| Suite | Result |
|---|---|
| Rust: server, runtime, authz and boundary crates | 352 passed, 0 failed, 4 ignored |
| Rust: full workspace, first run (`cargo test --workspace --release`) | 582 passed, **4 failed**, 4 ignored |
| Rust: full workspace, final tree (`b41ffaa`), 81 test binaries | 586 passed, 0 failed, 4 ignored |
| JS suite (`npm test`), final tree | 74/74 |
| `@authboundry/local` suite, against the server built from the final tree | 15/15 |
| `conformance/appport-delegation`, `@appport/core` 1.13.0 + server 1.5.0 | 9/9, one `@appport/core` copy installed |
| `conformance/appport-delegation`, `@appport/core` 1.14.0 + server 1.5.1 | 9/9, one `@appport/core` copy installed |
| `release-manifest.mjs check` | OK |

The first full workspace run found 4 more tests that relied on implicit lending, outside the crates
first run:

- `feltdb-adapter` `durable_authority`: 2 tests. They now name the delegator, and still test that
  grants and revocations survive a restart and are shared.
- The `saas_basic` example's `backend_boundary`: 2 tests. They showed that the boundary had no way
  to name a delegator. `x-on-behalf-of` was added, and the tests use it. They now also assert that
  the agent's unnamed request is denied (`delegation_missing`).

A second full workspace run then failed 1 test (585 passed): `agents_act_within_their_delegation`
expected the boundary context to name the delegator. The boundary now projects the grant that
decided the request (looked up by the decision's `delegation_id`) into its context. Routes that are
only authenticated carry no delegation, because an unverified `x-on-behalf-of` claim is not
projected. The example's create-invoice response reports `delegated_by`, and the test asserts it.

The final run, on AuthBoundry `b41ffaa` (after `c5de0b8`), is the table above: the full Rust
workspace, the JS suite, the local suite and both conformance sets, all run in one sequence on the
same tree with the binary rebuilt first.

**Search.** The full suite, with `AUTHBOUNDRY_CHECKOUT` pointing at AuthBoundry `b41ffaa` and its
rebuilt binary, ran 189
tests: 188 passed, 1 skipped (the existing env-gated external CDP test), 0 failed. These include:

- the 9 AuthBoundry conformance tests, run on Search's own AppPort packages (`@appport/core` 1.14.0,
  `@appport/server` 1.5.1);
- the Search discovery test: discovering the AuthBoundry-protected application ran no handler, and
  Search's API key was refused there.

Without `AUTHBOUNDRY_CHECKOUT`, the test is skipped with its reason stated.

## Not done, and risks

- **Not released or merged.** Nothing is published. AuthBoundry 1.21.0 exists only on its branch.
  Its committed `native/<platform>` binaries are still the 1.20.0 ones; the release workflow
  rebuilds them. Until it does, tests here use the source-built server (`AUTHBOUNDRY_CLI_PATH`).
- **Control-plane operations unchanged.** `authorize_control_operation` (authority.* operations)
  still evaluates a principal with its delegations. Bootstrap relies on genesis delegations there.
  It was outside the requested paths (AppPort, check route, boundary runtime). It is recorded as a
  remaining review item, not changed.
- **Boundary requests name the delegator in a header.** Requests through the boundary use
  `x-on-behalf-of` (or an `on_behalf_of` field). Before the correction, an agent's boundary session
  borrowed "the first delegation found". AuthBoundry's own `saas_basic` example now sends the header.
  Applications that relied on the old behaviour must add it.
- **Breaking.** Callers that relied on implicit lending are denied (`delegation_missing`) until
  they name the delegator. Existing grants are not migrated or reinterpreted.
- **Version choice.** The version is a 1.x minor (1.21.0), not 2.0.0, following AuthBoundry's own
  convention: breaking security fixes ship as labelled minors, and the `authboundry` shim is versioned
  `2.<core minor>.<core patch>`. A 2.0.0 core would make the shim version go backwards.
- **Formatting.** `cargo fmt --check` already reports drift in about 25 AuthBoundry files on
  `main`. The new code is formatted, and files already drifting upstream were not reformatted.
