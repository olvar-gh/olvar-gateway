# Security policy

## Supported versions

Security fixes land on `main` and in the latest release. Older releases do not receive fixes.

## Reporting a vulnerability

Report a vulnerability privately through the **Report a vulnerability** button on this repository's
**Security** tab. Private vulnerability reporting is enabled. Never open a public issue for a vulnerability.

## Secrets

Secrets belong only in the env files, Edge Function secrets and Supabase Vault described in
[docs/DEPLOY.md](docs/DEPLOY.md) and must never be committed.
