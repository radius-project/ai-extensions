// Compiled to app.json with Bicep 0.46.1 and the Radius extension:
// bicep build app.bicep --outfile app.json
extension radius

param environment string
param names array = ['x', 'y']

var fixed = ['a', 'b', 'c']

resource app 'Radius.Core/applications@2025-08-01-preview' = {
  name: 'app'
  properties: {
    environment: environment
  }
}

resource bucket 'Radius.Storage/objectStorage@2025-08-01-preview' = {
  name: 'bucket'
  properties: {
    environment: environment
    application: app.id
  }
}

resource ranged 'Radius.Storage/objectStorage@2025-08-01-preview' = [for i in range(0, 2): {
  name: 'ranged${i}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromVariable 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in fixed: {
  name: 'variable-${name}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromLiteral 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in ['p', 'q']: {
  name: 'literal-${name}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromParameter 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in names: {
  name: 'parameter-${name}'
  properties: {
    environment: environment
    application: app.id
  }
}]

// Uses bucket through a property only.
resource reads 'Radius.Compute/containers@2025-08-01-preview' = {
  name: 'reads'
  properties: {
    environment: environment
    application: app.id
    containers: {
      web: {
        image: 'nginx'
        env: {
          BUCKET: { value: bucket.properties.containerName }
          RANGED: { value: ranged[1].properties.containerName }
        }
      }
    }
  }
}

// Connected to bucket and to every instance of ranged, which it depends on as
// a whole, and to one instance of each other loop.
resource connected 'Radius.Compute/containers@2025-08-01-preview' = {
  name: 'connected'
  properties: {
    environment: environment
    application: app.id
    containers: {
      web: {
        image: 'nginx'
        env: {
          BUCKET: { value: bucket.properties.containerName }
        }
      }
    }
    connections: {
      bucket: { source: bucket.id }
      ranged0: { source: ranged[0].id }
      ranged1: { source: ranged[1].id }
      fromVariable0: { source: fromVariable[0].id }
      fromVariable1: { source: fromVariable[1].id }
      fromLiteral0: { source: fromLiteral[0].id }
      fromLiteral1: { source: fromLiteral[1].id }
      fromParameter0: { source: fromParameter[0].id }
    }
  }
  dependsOn: [ranged, fromVariable, fromLiteral, fromParameter]
}
