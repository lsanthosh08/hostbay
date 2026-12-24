# Security Policy

Hostbay handles SSH keys, database credentials, AWS profiles and secrets, VPN configurations, and a privileged helper (`hostbay-netd`) on Linux, macOS, and Windows. We take security issues seriously.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub's private vulnerability reporting on this repository (**Security → Advisories → Report a vulnerability**). Include:

- Affected version / commit and operating system
- Clear reproduction steps or root-cause description (no destructive payloads)
- Expected vs. actual behavior and potential impact

## Supported Versions

Security fixes are applied directly to `main` and shipped in the latest tagged release.

## Known Tradeoffs

- **AWS CLI compatibility:** AWS access keys saved via the AWS tab are stored in `~/.aws/credentials` (mode `0600`) in plaintext because the AWS CLI requires that format. Hostbay's own vault secrets are always AES-256-GCM encrypted.
- **Browser PAC proxy (KTD11):** When opening a browser through an app-scoped VPN on macOS, `hostbay-vpn` exposes a loopback-only SOCKS5 listener without authentication because Chromium does not support authenticated SOCKS5.
- **Code signing:** Release binaries on macOS and Windows are not yet Developer ID / Authenticode signed. Always verify downloaded releases against `SHA256SUMS` and the signed update manifest.
