# Captured Bicep output

The stage-skill tests feed these compiled templates to the checks through the fake Bicep, so the checks read the shapes that Bicep emits, such as `[reference(format('caches[{0}]', 0)).properties.secrets.name]` for one item of a copy loop.

Each `compiled.json` is the output of Bicep CLI 0.42.1 for the `app.bicep` beside it, with [`bicepconfig.json`](bicepconfig.json). To capture one again, copy `bicepconfig.json` into its folder and run:

```sh
bicep build app.bicep --stdout --no-restore > compiled.json
```

The command needs the `br:biceptypes.azurecr.io/radius:0.61` extension in the Bicep cache, which `bicep restore app.bicep` downloads. Capture a template again when a supported Bicep version changes its shape.

`sarif-diagnostics/diagnostics.sarif.json` is the SARIF that Bicep CLI 0.42.1 printed on stderr for the `app.bicep` beside it, with the `bicepconfig.json` in that folder, which sets `no-unused-vars` to `info`. Bicep 0.44.1 prints the same results. To capture it again, run the command below in that folder, then replace each `file://` URI with `file:///workspace/app.bicep`:

```sh
bicep build app.bicep --diagnostics-format sarif --stdout --no-restore 2> diagnostics.sarif.json
```

| Folder                     | What it shows                                                                                                                                              |
|----------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `looped-connection-source` | Connections whose source is the Recipe secret name of a copy-loop item, by a literal index and by a parameter, and the `dependsOn` entries for those items |
| `sarif-diagnostics`        | An `info` linter finding, which SARIF writes as a `note`, a warning, which has no `level`, and an error                                                    |
| `username-copy`            | A username that a variable sets, a consumer that reads the same variable, and a consumer that repeats its value                                            |
