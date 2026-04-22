# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-04-22

### Added

- `splunk_search` tool — async SPL search with progress polling
- `splunk_oneshot` tool — synchronous export search for quick queries
- `splunk_list_indexes` tool — list accessible Splunk indexes
- `splunk_list_jobs` tool — list recent search jobs
- OAuth 2 client credentials authentication (auto token refresh)
- Static bearer token authentication
- `/splunk-config` command for interactive TUI configuration
- `/splunk-test` command for connectivity testing
- Footer status bar showing active Splunk host
- Session config persistence (non-sensitive fields only)
