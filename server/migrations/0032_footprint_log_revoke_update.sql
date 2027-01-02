-- Defense-in-depth: remove inherited default UPDATE grant from append-only provenance ledger.
REVOKE UPDATE ON lp_v2.footprint_sources_log FROM leadpulse_app;
