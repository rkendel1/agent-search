# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open this repository's **Security** tab and use
**Report a vulnerability** (private vulnerability reporting). If that option is not available, open
a public issue that asks for a private contact, **without any details of the vulnerability**.

Please include the affected version or commit, the configuration involved, steps to reproduce,
and the impact you observed. Do not test against installations you do not operate.

What to expect: an acknowledgement, an assessment, and a fix released as a patch version with a
changelog entry under "Security fixes". Credit is given if you want it. There is no bug bounty.

## Supported versions

| Version | Supported |
|---|---|
| latest 0.x minor | yes (security fixes) |
| older 0.x | no: upgrade |
| development branches before 0.1.0 | no |

## Scope and design boundaries

These are intended properties. A way to break one is a vulnerability:

- Discovery is not authorization, and authorization is not execution. Search never invokes a
  discovered capability, and never sends credentials to a discovered endpoint.
- Retrieval refuses private, loopback and link-local destinations, including after redirects and
  DNS rebinding, unless the operator enabled development loopback ports on a loopback-bound
  server.
- API keys are stored as verifier hashes. Secrets are shown once and never logged.
- Federation:
  - peers are registered explicitly by an operator;
  - a peer's signing key is trusted only through an operator decision by fingerprint;
  - invalid signatures are never accepted as unsigned;
  - a known key is never silently replaced;
  - a peer cannot write anything outside its own imports.
- Private signing keys are never returned by any API, CLI command or log. They are never stored
  as ordinary records.

Known limitations, which are documented and not treated as vulnerabilities, are listed in the
release notes ([docs/release-notes/0.1.0.md](docs/release-notes/0.1.0.md)).

File permissions (0600) on key and secret files keep other local users out. They are not
encryption, and they do not protect against a compromised host or a privileged user.
