extension radius

var unused = 1

resource db 'Radius.Data/postgreSqlDatabases@2025-08-01-preview' = {
  name: 'db'
  properties: {
    environment: 'env'
    application: 'app'
  }
}

output name string = missing
