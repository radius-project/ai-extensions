# Wiring patterns for Stage 3

Each pattern shows one shape. Check the facts for your model with the type cards that `show-radius-type.mjs` prints: the properties, read-only outputs, and secret keys, and the module that the Recipe deploys and the values and secrets that it returns.

## Contents

- A database whose credentials you choose
- TLS to a managed database
- A service whose Recipe makes the credential
- An AWS service that uses IAM access
- The Region of an AWS service
- A credential property that takes a secret resource
- The app's own secrets
- Another workload in the app
- A persistent volume
- Image builds and the registry secret

## A database whose credentials you choose

PostgreSQL, MySQL, and SQL Server take `username` and `password` on the resource. Put the username in a variable that the resource and each consumer read. Take the password from a `@secure()` parameter with no default, put it in an app secret, and read it with `secretKeyRef`. Read the host, port, and database from the resource's outputs.

```bicep
@secure()
param postgresPassword string

var postgresUsername = 'myadmin'

resource postgresDb 'Radius.Data/postgreSqlDatabases@2025-08-01-preview' = {
  name: 'postgres'
  properties: {
    // ...the Stage 1 and Stage 2 properties stay as they are
    username: postgresUsername
    password: postgresPassword
  }
}

// In the container that uses it, in the format that its parser reads:
env: {
  DB_HOST: { value: postgresDb.properties.host }
  DB_PORT: { value: string(postgresDb.properties.port) }
  DB_NAME: { value: postgresDb.properties.database }
  DB_USER: { value: postgresUsername }
  DB_PASSWORD: {
    valueFrom: {
      secretKeyRef: {
        secretName: appSecrets.name
        key: 'postgresPassword'
      }
    }
  }
}
```

A connection to a database does not pass its password to the container, so read it from your secret as above.

MongoDB's Recipes read its password from the `<database resource name>-mongodb-credentials` secret that Stage 1 writes, which the database depends on. Keep both, and read the Recipe's connection string as the next section shows. If the check reports them missing, add them as it says.

## TLS to a managed database

The managed cloud databases require TLS by default. Do not set the database's own `tls` or `port` property: Stage 1 and the Recipe own them. When Stage 1 set `tls` to `'optional'` for a client that can't use TLS, that client connects without TLS. Wire every other client of the database with TLS as below.

On Azure, turn TLS on in the client's own setting, such as `sslmode=require` in a URL, or a TLS flag. Azure's database certificates chain to CAs that default trust stores have.

On AWS, MySQL, PostgreSQL, SQL Server, and MongoDB certificates chain to the Amazon RDS CA, which default trust stores lack, so a client that verifies the server fails without it. In the provider's managed Recipe pack, the Recipe of each of these types stores the CA bundle as `ca.pem` in a Kubernetes Secret. A Recipe that the user supplies for the target Environment decides its own CA, so take it from that Recipe's outputs instead. With the managed pack, mount the Secret in each container that connects to the database, and point the client at the file:

```bicep
// On the containers resource, one volume for each of these databases that it connects to.
// The Recipe names the Secret with this expression: copy it with your database's symbolic name,
// and its type's word before -rds-ca: mysql, postgresql, sqlserver, or mongodb.
volumes: {
  postgresDbCa: {
    secretName: '${length(postgresDb.name) <= 43 && postgresDb.name == toLower(postgresDb.name) ? postgresDb.name : '${toLower(take(postgresDb.name, 29))}-${uniqueString(postgresDb.name)}'}-postgresql-rds-ca'
  }
}
// On each container that connects to it:
volumeMounts: [
  {
    volumeName: 'postgresDbCa'
    mountPath: '/etc/ssl/rds/postgres'
  }
]
```

Kubernetes mounts a secret volume read-only. Here the file is `/etc/ssl/rds/postgres/ca.pem`. Set it in the client's setting, in the form that its parser reads, and verify the server:

| Client | Setting |
| --- | --- |
| libpq: psql, psycopg, pgx, Ruby pg | `sslmode=verify-full&sslrootcert=<file>` in the URL, or `PGSSLMODE=verify-full` and `PGSSLROOTCERT=<file>` |
| node-postgres (`pg`) | `sslmode=verify-full&sslrootcert=<file>` in the connection string, or `ssl: { ca: <file contents> }`. It reads `sslmode=require` as `verify-full`, so `require` without the CA fails. |
| Npgsql | `SSL Mode=VerifyFull;Root Certificate=<file>` |
| mysql2 | `ssl: { ca: <file contents>, verifyIdentity: true }`: without `verifyIdentity`, it doesn't check the host name |
| mysql for Node.js | `ssl: { ca: <file contents> }`. It checks the chain, and has no setting to check the host name. |
| MySQL CLI and C clients | `--ssl-mode=VERIFY_IDENTITY --ssl-ca=<file>` |
| PyMySQL | `ssl_ca=<file>`, `ssl_verify_cert=True`, and `ssl_verify_identity=True`: `ssl_ca` alone does not verify |
| mysqlclient | `ssl={'ca': <file>}` and `ssl_mode='VERIFY_IDENTITY'` |
| MongoDB drivers for Node.js, Python, and Go, mongosh | `tls=true&tlsCAFile=<file>` in the URI, or the app's own CA file setting |
| tedious and mssql for Node.js | `options: { encrypt: true, cryptoCredentialsDetails: { ca: <file contents> } }` |
| ODBC Driver 18, .NET on Linux (SqlClient, the MongoDB driver), Go | `SSL_CERT_FILE=<file>`. It replaces the system CA bundle file, so use it only when the process makes no other TLS calls. |
| JDBC | PostgreSQL: `sslmode=verify-full&sslrootcert=<file>`. MariaDB Connector/J: `sslMode=verify-full&serverSslCert=<file>`. MySQL Connector/J (with `sslMode=VERIFY_IDENTITY`), the SQL Server driver, and the Java MongoDB driver read only a trust store (`trustCertificateKeyStoreUrl`, `trustStore`, `javax.net.ssl.trustStore`): when the image has `keytool`, build one from the file in `command` before the app starts. |
| A Node.js client with no CA setting | `NODE_EXTRA_CA_CERTS=<file>`, which Node.js adds to its trust store at start. It doesn't turn TLS on, so also set the client's TLS setting, such as `PGSSLMODE=verify-full`. |

When the client can't take the file, name it as a gap. Never add a parameter or a secret for the CA: deploy fills a `@secure()` parameter that has no default with random characters. On Azure, add no such volume: no Azure Recipe creates the Secret.

## A service whose Recipe makes the credential

Redis, MongoDB, Kafka, object storage, AI models, and search services: the Recipe creates the key or connection string. The type card lists it under `secrets`. When the card shows the Recipe's implementation, its `values` and `secrets` lines are what the Recipe returns: read only those keys, even when the schema lists more. Read it in one of two ways:

- A whole value: `secretKeyRef: { secretName: redisCache.properties.secrets.name, key: 'accessKey' }`.
- Part of a value that you compose: give the container a connection, `connections: { rediscache: { source: redisCache.id } }`, and use `$(CONNECTION_REDISCACHE_ACCESSKEY)` inside an env value. The containers Recipe sets `CONNECTION_<CONNECTION NAME>_<KEY>` for each property and secret of a connected resource, unless the connection sets `disableDefaultEnvVars: true`. Each name is the connection key and the key in upper case, with no `_` added: the connection `redisCache` and the key `accessKey` give `CONNECTION_REDISCACHE_ACCESSKEY`. In a plain env value, Kubernetes expands `$(NAME)` only for secret-backed variables and plain values whose names sort before it. Ordinary `CONNECTION_*` values come last, so a plain value cannot read them.

Do not invent a password for these services.

## An AWS service that uses IAM access

On AWS, object storage, AI models, search, and each custom type that declares `awsIamPolicy` give the app access through its container's IAM role, not a key. The containers Recipe adds a resource's access to the role only when the container has a connection to it, so give each container that uses such a resource one, even when it also reads the resource's outputs. The predefined types get `awsIamPolicy` from the AWS deploy even when their type cards lack it, so a card without it is not a gap:

```bicep
connections: {
  orders: {
    source: ordersQueue.id
    disableDefaultEnvVars: true
  }
}
```

This keeps the Stage 1 connection; it does not add one. Remove the Stage 1 `dependsOn` entry for the resource, as for any reference. Without the connection the model deploys, and the app's calls fail with `AccessDenied`. The check fails on it as `aws-iam-connection`.

The pods get credentials for the role through EKS Pod Identity, and the app's AWS SDK finds them through its default credentials. Set the resource's identifiers, such as a bucket or queue name, a URL, and its Region, from its outputs. Do not add an access key, a secret key, or a profile setting. If the app's code works only with keys that it reads from its own settings, name that gap in your reply.

## The Region of an AWS service

On AWS, the object storage, AI model, and search Recipes return the AWS Region of the S3 bucket, the Bedrock model, or the OpenSearch domain as `region`. When the app reads a Region setting for its S3, Bedrock, or OpenSearch client, set it from that output, such as `STORAGE_REGION: { value: bucket.properties.region }`. OpenSearch clients sign each request for that Region. Azure Recipes do not return `region`.

## A credential property that takes a secret resource

Some types take a `Radius.Security/secrets` resource ID for a credential, such as `password: brokerSecret.id`. The type card's description says so, and names the data key that the Recipe reads, such as `password` for `Radius.Messaging/rabbitMQ`. Give that property its own secret resource whose data key is exactly that key, with the value from a `@secure()` parameter, and read it in the container from the same secret and key. Never assign the `@secure()` parameter to the property itself: the Recipe reads the property as a resource ID.

## The app's own secrets

Keys that the app needs and that no service creates, such as a session secret, an encryption key, or an admin password: take each from a `@secure()` parameter with no default, put them all in one `Radius.Security/secrets` resource, except a credential that a type takes as a secret resource ID, and read each with `secretKeyRef`.

Deploy fills each such parameter with random characters. When the code checks a key's length or decodes it, state that on the parameter: `@minLength` and `@maxLength`, and `@metadata({ format: 'hex' })` or `@metadata({ format: 'base64', bytes: <n> })`. A 32-byte hex key takes `@minLength(64)`, `@maxLength(64)`, and `format: 'hex'`.

```bicep
resource appSecrets 'Radius.Security/secrets@2025-08-01-preview' = {
  name: 'app-secrets'
  properties: {
    environment: environment
    application: app.id
    codeReference: '<the code that reads the first secret>'
    data: {
      postgresPassword: {
        value: postgresPassword
      }
      sessionSecret: {
        value: sessionSecret
      }
    }
  }
}
```

When the app reads a secret only from a file, mount the secret resource instead, and point the app's setting to the file. Each key becomes a file named after the key:

```bicep
// On the containers resource:
volumes: {
  secrets: {
    secretName: appSecrets.name
  }
}
// On the container that reads the file:
volumeMounts: [
  {
    volumeName: 'secrets'
    mountPath: '/run/secrets/app'
  }
]
```

## Another workload in the app

When a workload calls another workload, and the model already connects them, compose the address from the peer's `hosts` output with dot access, and the port that the peer listens on:

```bicep
API_URL: { value: 'http://${apiContainer.properties.hosts.api}:8080' }
```

`hosts` maps each container key to its Kubernetes Service. Do not add a reference to a workload that the model does not already connect: that adds a connection, and Stage 3 adds none. When the peer already depends on this workload, a `hosts` reference makes a cycle. Use the literal host `<peer resource name>-<container key>`, in lower case, instead: the containers Recipe gives the peer's Kubernetes Service that name.

## A persistent volume

When the model connects a container to a `Radius.Compute/persistentVolumes` resource, mount it:

```bicep
// On the containers resource:
volumes: {
  data: {
    persistentVolume: {
      resourceId: dataVolume.id
    }
  }
}
// On the container that uses it:
volumeMounts: [
  {
    volumeName: 'data'
    mountPath: '<the path where the app writes its data>'
  }
]
```

## Image builds and the registry secret

Each `Radius.Compute/containerImages` resource needs `build.platforms`. Without it, the Recipe builds for linux/amd64 and linux/arm64 and cannot emulate, so a Dockerfile that does not cross-compile fails. Keep the platforms that the Dockerfile supports. When it builds for both, for example with `FROM --platform=$BUILDPLATFORM` stages that compile for `TARGETOS` and `TARGETARCH`, or with only steps that run on both platforms, keep both: `['linux/amd64', 'linux/arm64']`. Use `['linux/amd64']` only when the build or the deployment target calls for it, for example when a plain `FROM` stage has a `RUN` step, or when a `FROM --platform=$BUILDPLATFORM` stage builds a binary without `TARGETARCH` or `TARGETPLATFORM`. That binary runs only on the build machine's platform, linux/amd64, even when the final stage has no `RUN` step.

A Git build context leaves out `.git`. When the Dockerfile copies `.git`, or its build reads Git metadata, set `build.args: { BUILDKIT_CONTEXT_KEEP_GIT_DIR: '1' }`.

The Radius deploy workflow configures the containerImages Recipe to push with the credentials in a secret named `radius-ghcr-registry-creds`:

```bicep
@secure()
param registryUsername string

@secure()
param registryPassword string

// Do not change this name. The deploy workflow configures the containerImages Recipe to read it.
resource registryCreds 'Radius.Security/secrets@2025-08-01-preview' = {
  name: 'radius-ghcr-registry-creds'
  properties: {
    environment: environment
    application: app.id
    // The graph hides this secret, so its reference needs no line.
    codeReference: '.radius/app.bicep'
    data: {
      username: {
        value: registryUsername
      }
      password: {
        value: registryPassword
      }
    }
  }
}
```

Add `dependsOn: [registryCreds]` to each `containerImages` resource.
