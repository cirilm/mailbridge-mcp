# Security policy

MailBridge handles access to people's mailboxes. We take vulnerabilities seriously.

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting ("Report a vulnerability" on the Security tab of this repository).

Include:

- affected version or commit
- steps to reproduce
- impact (what an attacker can read, send or change)

You will get an acknowledgement within 5 working days. We aim to ship a fix for confirmed critical issues within 30 days and will credit you in the release notes unless you prefer otherwise.

## Scope

In scope: this repository's code, default configuration and Docker images.

Out of scope: vulnerabilities in third-party providers (Microsoft, Google, IMAP servers) and issues that need an already-compromised host.

## Supported versions

Only the latest release receives security fixes during the 0.x phase.
