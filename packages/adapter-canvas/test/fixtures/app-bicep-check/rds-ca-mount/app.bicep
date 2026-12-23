extension radius

param environment string

@secure()
param postgresPassword string

@secure()
param mongoDbPassword string

var postgresUsername = 'myadmin'

resource app 'Radius.Core/applications@2025-08-01-preview' = {
  name: 'test-app'
  properties: {
    environment: environment
  }
}

resource postgresDb 'Radius.Data/postgreSqlDatabases@2025-08-01-preview' = {
  name: 'Orders-Database-For-The-Storefront-Primary'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'src/db.ts#L1'
    username: postgresUsername
    password: postgresPassword
  }
}

resource mongoCredentials 'Radius.Security/secrets@2025-08-01-preview' = {
  name: 'catalog-mongodb-credentials'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'src/catalog.ts#L1'
    data: {
      password: {
        value: mongoDbPassword
      }
    }
  }
}

resource mongoDb 'Radius.Data/mongoDatabases@2025-08-01-preview' = {
  name: 'catalog'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'src/catalog.ts#L1'
  }
  dependsOn: [
    mongoCredentials
  ]
}

resource appSecrets 'Radius.Security/secrets@2025-08-01-preview' = {
  name: 'app-secrets'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'src/db.ts#L2'
    data: {
      postgresPassword: {
        value: postgresPassword
      }
    }
  }
}

resource web 'Radius.Compute/containers@2025-08-01-preview' = {
  name: 'web'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'src/web.ts#L1'
    containers: {
      web: {
        image: 'example.invalid/web:latest'
        env: {
          DB_HOST: {
            value: postgresDb.properties.host
          }
          DB_PASSWORD: {
            valueFrom: {
              secretKeyRef: {
                secretName: appSecrets.name
                key: 'postgresPassword'
              }
            }
          }
          PGSSLMODE: {
            value: 'verify-full'
          }
          PGSSLROOTCERT: {
            value: '/etc/ssl/rds/orders/ca.pem'
          }
          MONGO_URL: {
            valueFrom: {
              secretKeyRef: {
                secretName: mongoDb.properties.secrets.name
                key: 'connectionString'
              }
            }
          }
          MONGO_TLS_CA_FILE: {
            value: '/etc/ssl/rds/catalog/ca.pem'
          }
        }
        volumeMounts: [
          {
            volumeName: 'postgresDbCa'
            mountPath: '/etc/ssl/rds/orders'
          }
          {
            volumeName: 'mongoDbCa'
            mountPath: '/etc/ssl/rds/catalog'
          }
        ]
      }
    }
    volumes: {
      postgresDbCa: {
        secretName: '${length(postgresDb.name) <= 43 && postgresDb.name == toLower(postgresDb.name) ? postgresDb.name : '${toLower(take(postgresDb.name, 29))}-${uniqueString(postgresDb.name)}'}-postgresql-rds-ca'
      }
      mongoDbCa: {
        secretName: '${length(mongoDb.name) <= 43 && mongoDb.name == toLower(mongoDb.name) ? mongoDb.name : '${toLower(take(mongoDb.name, 29))}-${uniqueString(mongoDb.name)}'}-mongodb-rds-ca'
      }
    }
  }
}
