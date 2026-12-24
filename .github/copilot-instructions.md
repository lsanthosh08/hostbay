# Copilot Instructions for Hostbay

Hostbay is an open-source cross-platform desktop app built on **Wails v3** (Go backend in `internal/` and `cmd/`, React + TypeScript + Tailwind UI in `src/`, Rust RDP helper in `rdp-helper/`).

## Architecture

- Go backend: `main.go`, `internal/` (SSH/SFTP, RDP/VNC/SPICE, databases, containers, Kubernetes, AWS, VPN/netd, AI, MCP, sync, backup, secrets), `cmd/` (`hostbay-netd`, `hostbay-vpn`, `hostbay-sso`, `sign-manifest`)
- React UI: `src/` (`tabs/`, `shell/`, `components/`, `state/`, `ui/`, `i18n/`)
- Rust helper: `rdp-helper/src/` (IronRDP session per process over stdin/stdout)
- See `CLAUDE.md` for public repository hygiene and commit rules.

## Verification

- Go: `go test ./...` (build UI first with `npm run build` if `dist/` is missing; on Linux use `-tags gtk3` when GTK/WebKitGTK dev libs are installed)
- UI: `npx vitest run` and `npm run build`
- Rust: `cargo test --locked` inside `rdp-helper/`

## Security Rules

- Never weaken SSH host-key verification or TLS certificate pinning.
- Never pass secrets on command lines or environment variables, and never expose unrequested local paths directly from WebView calls.
- Keep the CSP in `index.html` strict (no inline scripts except the hashed theme snippet; keep `src/csp.test.ts` green).
- Never commit real hostnames, internal IPs, organization names, keys, or tokens.
