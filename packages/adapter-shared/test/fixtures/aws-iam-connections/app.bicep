// Compiled to app.json with Bicep 0.46.1 and the Radius extension:
// bicep build app.bicep --outfile app.json
extension radius

param environment string
param names array = ['x', 'y']

var fixed = ['a', 'b', 'c']
var pair = ['a', 'b']
var built = [for i in range(0, 2): 'b${i}']
var nested = [for name in built: name]
var two = 2
var keyed = { one: 1, two: 2 }
var joined = concat(take(fixed, 1), skip(pair, 1))
var spread = [...take(fixed, 1), 'z']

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

resource fromBuilt 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in built: {
  name: 'frombuilt-${uniqueString(string(name))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromNested 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in nested: {
  name: 'fromnested-${uniqueString(string(name))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromRangeOfLength 'Radius.Storage/objectStorage@2025-08-01-preview' = [for i in range(0, length(pair)): {
  name: 'fromrangeoflength-${uniqueString(string(i))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromRangeOfVariable 'Radius.Storage/objectStorage@2025-08-01-preview' = [for i in range(1, two): {
  name: 'fromrangeofvariable-${uniqueString(string(i))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromItems 'Radius.Storage/objectStorage@2025-08-01-preview' = [for entry in items(keyed): {
  name: 'fromitems-${uniqueString(string(entry))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromJoined 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in joined: {
  name: 'fromjoined-${uniqueString(string(name))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromSpread 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in spread: {
  name: 'fromspread-${uniqueString(string(name))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromInlineSpread 'Radius.Storage/objectStorage@2025-08-01-preview' = [for name in [...pair, 'c']: {
  name: 'frominlinespread-${uniqueString(string(name))}'
  properties: {
    environment: environment
    application: app.id
  }
}]

resource fromRangeOfParameter 'Radius.Storage/objectStorage@2025-08-01-preview' = [for i in range(0, length(names)): {
  name: 'fromrangeofparameter-${uniqueString(string(i))}'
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
// a whole, and to every instance of each fixed-size loop except fromVariable,
// which has a third. The parameter-sized loops can't be checked.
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
      fromBuilt0: { source: fromBuilt[0].id }
      fromBuilt1: { source: fromBuilt[1].id }
      fromNested0: { source: fromNested[0].id }
      fromNested1: { source: fromNested[1].id }
      fromRangeOfLength0: { source: fromRangeOfLength[0].id }
      fromRangeOfLength1: { source: fromRangeOfLength[1].id }
      fromRangeOfVariable0: { source: fromRangeOfVariable[0].id }
      fromRangeOfVariable1: { source: fromRangeOfVariable[1].id }
      fromItems0: { source: fromItems[0].id }
      fromItems1: { source: fromItems[1].id }
      fromJoined0: { source: fromJoined[0].id }
      fromJoined1: { source: fromJoined[1].id }
      fromSpread0: { source: fromSpread[0].id }
      fromSpread1: { source: fromSpread[1].id }
      fromInlineSpread0: { source: fromInlineSpread[0].id }
      fromInlineSpread1: { source: fromInlineSpread[1].id }
      fromInlineSpread2: { source: fromInlineSpread[2].id }
      fromRangeOfParameter0: { source: fromRangeOfParameter[0].id }
    }
  }
  dependsOn: [
    ranged
    fromVariable
    fromLiteral
    fromParameter
    fromBuilt
    fromNested
    fromRangeOfLength
    fromRangeOfVariable
    fromItems
    fromJoined
    fromSpread
    fromInlineSpread
    fromRangeOfParameter
  ]
}
