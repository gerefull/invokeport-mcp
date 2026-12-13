# InvokePort schema checks

This action runs on Node 24 with no credentials or network calls. It checks JSON files in your workspace. It does not execute MCP tools, call servers or resolve remote references.

After a trusted checkout, use either step below. Do not execute a modified action from an untrusted pull request with privileged credentials. Use read-only permissions. Review the bundle before distribution.

```yaml
- uses: gerefull/invokeport-mcp/schema-check@schema-check-v1.0.0
  with:
    file: contracts/tools.json
    strict: 'true'
- uses: gerefull/invokeport-mcp/schema-check@schema-check-v1.0.0
  with:
    baseline: contracts/previous.json
    file: contracts/current.json
```

The first mode accepts a complete tool array, tools object or tools/list result. Merge pages before checking. The second runs a partial static OpenAPI 3.0/3.1 comparison. The input budget is 128 KiB per check after normalization, up to 128 tools. Use relative paths to non-hidden JSON files in the workspace.

Exit 0 means no blocking findings under the chosen rules. Exit 1 means errors, breaking changes, truncated findings or strict-mode warnings. Exit 2 means invalid input. Logs only contain totals. Inspect tool findings privately with the in-browser scanner. Neither mode certifies compatibility or security.
