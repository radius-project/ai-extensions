// The file of a made-up cloud with an API key, as `rad cloud publish` writes it.
export function fabrikamDescription(name = "fabrikam"): string {
  return `image: ghcr.io/fabrikam/plugin-${name}@sha256:9715c1064d8f324e565133806bc43a57baddab1e51604d186ddb671c4db66f23
name: ${name}
displayName: Fabrikam
namespace: Fabrikam
scope:
- projects
- regions
consoleURL: https://console.fabrikam.example/projects/{project}?region={region}
credentials:
- kind: apiKey
  auth: apiKey
  apiKey:
    header: X-Fabrikam-Key
  description: An API key, which Radius sends in the X-Fabrikam-Key header.
  fields:
  - key
types:
- Fabrikam.Storage/Bucket
- Fabrikam.Queue/Topic
recipePack:
  repository: https://github.com/fabrikam/recipes
  path: packs/fabrikam.bicep
  commit: 4f1c0d2e7b9a5c3d8e6f1a2b3c4d5e6f7a8b9c0d
`;
}
