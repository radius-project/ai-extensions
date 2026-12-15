extension radius

param environment string

@secure()
@description('Public PEM contents from https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem.')
param documentDbCaBundle string

@secure()
param mongoDbPassword string

resource app 'Radius.Core/applications@2025-08-01-preview' = {
  name: 'test-app'
  properties: {
    environment: environment
  }
}

resource mongoCredentials 'Radius.Security/secrets@2025-08-01-preview' = {
  name: 'mongo-mongodb-credentials'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'lib/db.js#L1'
    data: {
      password: {
        value: mongoDbPassword
      }
    }
  }
}

resource mongoDb 'Radius.Data/mongoDatabases@2025-08-01-preview' = {
  name: 'mongo'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'lib/db.js#L1'
  }
  dependsOn: [
    mongoCredentials
  ]
}

resource caSecret 'Radius.Security/secrets@2025-08-01-preview' = {
  name: 'admin-ui'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'config.default.js#L1'
    data: {
      bundle: {
        value: documentDbCaBundle
      }
    }
  }
}

resource admin 'Radius.Compute/containers@2025-08-01-preview' = {
  name: 'admin'
  properties: {
    environment: environment
    application: app.id
    codeReference: 'config.default.js#L2'
    containers: {
      admin: {
        image: 'example.invalid/admin:latest'
        env: {
          MONGO_URL: {
            valueFrom: {
              secretKeyRef: {
                secretName: mongoDb.properties.secrets.name
                key: 'connectionString'
              }
            }
          }
          MONGODB_TLS_CA_FILE: {
            value: '/run/secrets/admin-ui/bundle'
          }
        }
        volumeMounts: [
          {
            volumeName: 'secrets'
            mountPath: '/run/secrets/admin-ui'
          }
        ]
      }
    }
    volumes: {
      secrets: {
        secretName: caSecret.name
      }
    }
  }
}
