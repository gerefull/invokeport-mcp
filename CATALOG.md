# InvokePort tool schemas · December 13, 2026

**Publisher self-check** of the 11 tool definitions in our public [server card](https://invokeport.com/.well-known/mcp/server-card.json). The [saved tool list](catalog-2026-12-13.json) produced **0 errors, 0 warnings and 1 informational note** with [schema-check v1.0.0](https://github.com/gerefull/invokeport-mcp/tree/schema-check-v1.0.0/schema-check). This historical result covers static schemas only. Tool execution, uptime and security are outside its scope.

The input to `invokeport_openapi_security` permits additional properties at `/inputSchema/properties/input`. We kept it open because it accepts OpenAPI documents with optional fields and extensions. Clients requiring closed objects should check compatibility before enabling strict output.

## Reproduce the result

Open the [browser checker](https://invokeport.com/tools/agent-readiness) and paste the saved JSON. To run the same offline check from this repository on Node 24, use the following command in a POSIX shell.

```sh
INPUT_FILE=catalog-2026-12-13.json INPUT_STRICT=true node schema-check/index.mjs
```

The CLI prints counts of errors and warnings. The browser also shows the informational note. The file contains just the tools array inside a single JSON object, formatted with two spaces and a trailing LF.

SHA-256 · `19804ce6c69920aa0d8aed3b938ac58d5bae0519e7f84f6f28951164fbb58960`

## Check whether the snapshot still applies

Run `node catalog-check.mjs` to fetch the current public card once. It makes no MCP tool calls. The comparison includes tool and field order. A difference calls for a new check and may be cosmetic. If the card is unavailable, the current result is unknown. The comparison expires at 00:00 UTC on January 12, 2027. Run `node --test catalog-check.test.mjs` to test these cases offline.

[See recent observations in Radar](https://invokeport.com/radar/sources/invokeport)
