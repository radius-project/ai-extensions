import { describe, expect, it } from "vitest";
import {
  customTypesWithAwsIamPolicy,
  missingAwsIamConnections,
  resolvedTypesWithAwsIamPolicy
} from "./aws-iam-connections.js";

const IAM_TYPES = new Set([
  "Radius.Storage/objectStorage",
  "Radius.Resources/queues"
]);

function container(
  dependsOn: unknown,
  connections?: Record<string, unknown>
): Record<string, unknown> {
  return {
    type: "Radius.Compute/containers@2025-08-01-preview",
    properties: {
      name: "web",
      properties: connections === undefined ? {} : { connections }
    },
    dependsOn
  };
}

function plain(container: string, target: string) {
  return {
    container,
    target,
    reference: target,
    connection: target,
    everyInstance: false
  };
}

function model(resources: Record<string, unknown>): Record<string, unknown> {
  return {
    languageVersion: "2.0",
    resources: {
      app: { type: "Radius.Core/applications@2025-08-01-preview" },
      bucket: { type: "Radius.Storage/objectStorage@2025-08-01-preview" },
      buckets: {
        type: "Radius.Storage/objectStorage@2025-08-01-preview",
        copy: { name: "buckets", count: 2 }
      },
      queue: { type: "Radius.Resources/queues@2025-08-01-preview" },
      cache: { type: "Radius.Data/redisCaches@2025-08-01-preview" },
      ...resources
    }
  };
}

describe("missingAwsIamConnections", () => {
  it("reports each resource that grants IAM access and that the container only depends on", () => {
    const template = model({
      web: container(["app", "bucket", "queue", "cache"])
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([
      plain("web", "bucket"),
      plain("web", "queue")
    ]);
  });

  it("accepts a container connected to each resource it uses", () => {
    const template = model({
      web: container(["app", "bucket", "queue"], {
        files: { source: "[reference('bucket').id]" },
        orders: {
          source: "[reference('queue').id]",
          disableDefaultEnvVars: true
        }
      })
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([]);
  });

  it("matches a loop instance to the connection for that instance only", () => {
    const template = model({
      web: container(
        ["[format('buckets[{0}]', 0)]", "[format('buckets[{0}]', 1)]"],
        { files: { source: "[reference(format('buckets[{0}]', 1)).id]" } }
      )
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([
      {
        container: "web",
        target: "buckets",
        reference: "buckets[0]",
        connection: "buckets0",
        everyInstance: false
      }
    ]);
  });

  it("requires a connection to each instance when the container uses a whole loop", () => {
    const one = model({
      web: container(["buckets"], {
        buckets0: { source: "[reference(format('buckets[{0}]', 0)).id]" }
      })
    });
    const both = model({
      web: container(["buckets"], {
        buckets0: { source: "[reference(format('buckets[{0}]', 0)).id]" },
        buckets1: { source: "[reference(format('buckets[{0}]', 1)).id]" }
      })
    });

    expect(missingAwsIamConnections(one, IAM_TYPES)).toEqual([
      {
        container: "web",
        target: "buckets",
        reference: "buckets[1]",
        connection: "buckets1",
        everyInstance: true
      }
    ]);
    expect(missingAwsIamConnections(both, IAM_TYPES)).toEqual([]);
  });

  it("reports a whole loop whose size the template does not fix, and accepts an empty one", () => {
    const loop = (count: unknown) =>
      model({
        sized: {
          type: "Radius.Storage/objectStorage@2025-08-01-preview",
          copy: { name: "sized", count }
        },
        web: container(["sized"], {
          sized0: { source: "[reference(format('sized[{0}]', 0)).id]" }
        })
      });

    expect(
      missingAwsIamConnections(loop("[length(parameters('names'))]"), IAM_TYPES)
    ).toEqual([
      {
        container: "web",
        target: "sized",
        reference: "sized[0]",
        connection: "sized0",
        everyInstance: true
      }
    ]);
    expect(missingAwsIamConnections(loop(0), IAM_TYPES)).toEqual([]);
  });

  it("names a connection to an instance whose index is an expression after the loop", () => {
    const template = model({
      web: container(["[format('buckets[{0}]', copyIndex())]"])
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([
      {
        container: "web",
        target: "buckets",
        reference: "buckets[copyIndex()]",
        connection: "buckets",
        everyInstance: false
      }
    ]);
  });

  it.each([
    {
      name: "another resource's ID",
      source: "[reference('cache').id]"
    },
    {
      name: "a property of the resource",
      source: "[reference('bucket').properties.containerName]"
    },
    { name: "a parameter", source: "[parameters('bucketId')]" },
    { name: "a literal", source: "bucket" },
    { name: "an unknown expression", source: "[reference(variables('x')).id]" },
    { name: "a non-string", source: 7 }
  ])("does not count a connection whose source is $name", ({ source }) => {
    const template = model({
      web: container(["bucket"], { files: { source } })
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([
      plain("web", "bucket")
    ]);
  });

  it("ignores resources that are not containers, malformed entries, and dependencies it cannot resolve", () => {
    const template = model({
      worker: {
        type: "Radius.Compute/persistentVolumes@2025-08-01-preview",
        dependsOn: ["bucket"]
      },
      noDependencies: container(undefined),
      oddEntries: container([7, "missing", "cache"], {
        broken: "not an object"
      }),
      untyped: { dependsOn: ["bucket"] },
      wrong: "not a resource",
      untypedTarget: { dependsOn: [] },
      usesUntyped: container(["untypedTarget"]),
      noEnvelope: { ...container(["bucket"]), properties: "none" }
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([
      plain("noEnvelope", "bucket")
    ]);
  });

  it.each([null, "template", [], {}, { resources: [] }])(
    "finds nothing in a template without resources: %j",
    (template) => {
      expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([]);
    }
  );

  it("reports nothing when no type grants IAM access", () => {
    const template = model({ web: container(["bucket"]) });

    expect(missingAwsIamConnections(template, new Set())).toEqual([]);
  });
});

describe("customTypesWithAwsIamPolicy", () => {
  it("lists the types whose schema declares awsIamPolicy in any API version", () => {
    const yaml = `
namespace: Radius.Resources
types:
  queues:
    apiVersions:
      '2025-01-01-preview':
        schema:
          type: object
          properties:
            queue: { type: string }
      '2025-08-01-preview':
        schema:
          type: object
          properties:
            queue: { type: string }
            awsIamPolicy:
              type: string
              readOnly: true
  mailers:
    apiVersions:
      '2025-08-01-preview':
        schema:
          type: object
          properties:
            secrets: { type: object }
  noSchema:
    apiVersions:
      '2025-08-01-preview': {}
`;

    expect(customTypesWithAwsIamPolicy(yaml)).toEqual([
      "Radius.Resources/queues"
    ]);
  });

  it.each([
    {
      name: "YAML it cannot parse",
      text: "types: [",
      message: /not valid YAML/u
    },
    { name: "an empty file", text: "", message: /no namespace string/u },
    {
      name: "a file without types",
      text: "namespace: Radius.Resources\n",
      message: /no namespace string and types map/u
    },
    {
      name: "a type without apiVersions",
      text: "namespace: Radius.Resources\ntypes:\n  queues: {}\n",
      message: /type "queues" has no apiVersions/u
    },
    {
      name: "a type that is not a map",
      text: "namespace: Radius.Resources\ntypes:\n  queues: plain\n",
      message: /type "queues" has no apiVersions/u
    }
  ])("refuses $name", ({ text, message }) => {
    expect(() => customTypesWithAwsIamPolicy(text)).toThrow(message);
  });
});

describe("resolvedTypesWithAwsIamPolicy", () => {
  it("lists the resolved types that declare awsIamPolicy, without their versions", () => {
    expect(
      resolvedTypesWithAwsIamPolicy({
        "Radius.Storage/objectStorage@2025-08-01-preview": {
          containerName: false,
          awsIamPolicy: false
        },
        "Radius.Data/redisCaches@2025-08-01-preview": { host: false }
      })
    ).toEqual(["Radius.Storage/objectStorage"]);
  });
});
