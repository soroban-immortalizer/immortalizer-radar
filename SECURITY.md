# Security Policy

## Scope

This security policy applies to the `immortalizer-radar` backend service, Soroban RPC scanner, XDR builder, and autonomous keeper worker.

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report vulnerabilities privately by opening a GitHub Security Advisory on this repository or contacting the maintainers with:
- A description of the issue and affected endpoint/module.
- Steps to reproduce.
- Potential impact (e.g., keeper key exposure, SSRF via webhooks, auth bypass).

We aim to acknowledge reports within **48 hours**.

## Operational Security Best Practices

- **API Authentication:** Set `RADAR_API_KEY` in production to protect all mutating (`POST`, `PUT`, `DELETE`) routes.
- **Keeper Key Isolation:** Use a dedicated, minimally funded Stellar keypair for `KEEPER_SECRET_KEY_*` and never commit `.env` files.
- **Webhook URLs:** Only register trusted `https://` endpoints in production.
