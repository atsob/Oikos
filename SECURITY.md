# Security

## Report a problem privately

Oikos holds a household's finances, so please don't open a public issue for a security problem. Use
**[Report a vulnerability](https://github.com/atsob/Oikos/security/advisories/new)** instead (also under the repository's **Security** tab;
you need a GitHub account). Only the maintainer and you can see it.

It helps to include:

- the version, shown at the bottom of the sidebar, and how you installed it (Docker Compose, Unraid, Windows, another NAS);
- what happens, what you expected, and the steps to see it;
- the cause or a fix, if you know it.

Please leave out your own financial data, passwords and keys.

Reports are handled on a best-effort basis: security problems come first, but there is no guaranteed response time. Once a fix is released,
the release notes say what was wrong and who should update. You are thanked there by your GitHub name, unless you prefer not to be.

## Which versions get fixes

Only the newest release. Fixes are not added to older ones, so please [update](README.md#updating) before you report.

## If you run Oikos

- Turn on two-factor sign-in for every user. Admins are asked to.
- Don't forward Oikos's port on your router. To use it away from home, a VPN is safer.
- Keep a copy of the backups and of the `secrets` folder in another place.
