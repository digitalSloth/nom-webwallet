# Security Policy

## Reporting a vulnerability

Report security issues privately through GitHub: open [a private vulnerability report](https://github.com/digitalSloth/nom-webwallet/security/advisories/new) on this repository. Please don't open a public issue or pull request for a vulnerability until a fix is released.

Include:

- The affected surface: web app, browser extension, or both, and the version or commit.
- Steps to reproduce, or a proof of concept.
- The impact as you see it, for example key or seed exposure, a transaction sent without approval, or a site reading data it wasn't granted.

You'll get an acknowledgement within 7 days. Fixes are released as soon as they're ready, and the advisory is published after the release, crediting you unless you ask otherwise.

## Supported versions

Only the latest release of the web app and the extension receives security fixes.

## Scope

In scope: this repository's code, including the web app, the extension, its service worker, and the dApp provider and WalletConnect integrations.

Out of scope: issues in Zenon nodes, in `znn-typescript-sdk` (report those to its own repository), and attacks that need an already compromised device or browser.
