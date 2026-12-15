import { readFileSync } from "node:fs";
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
    everyInstance: false,
    uncountedLoop: false
  };
}

function instance(
  container: string,
  target: string,
  index: string,
  loop: "none" | "counted" | "uncounted" = "none"
) {
  return {
    container,
    target,
    reference: `${target}[${index}]`,
    connection: /^\d+$/u.test(index) ? `${target}${index}` : target,
    everyInstance: loop !== "none",
    uncountedLoop: loop === "uncounted"
  };
}

// Compiled by Bicep 0.46.1 from the app.bicep beside it.
const compiled: unknown = JSON.parse(
  readFileSync(
    new URL("../test/fixtures/aws-iam-connections/app.json", import.meta.url),
    "utf8"
  )
);

function model(resources: Record<string, unknown>): Record<string, unknown> {
  return {
    languageVersion: "2.0",
    resources: {
      app: { type: "Radius.Core/applications@2025-08-01-preview" },
      bucket: { type: "Radius.Storage/objectStorage@2025-08-01-preview" },
      buckets: {
        type: "Radius.Storage/objectStorage@2025-08-01-preview",
        copy: { name: "buckets", count: "[length(range(0, 2))]" }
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
      instance("web", "buckets", "0")
    ]);
  });

  it("checks the forms Bicep compiles a model to", () => {
    expect(missingAwsIamConnections(compiled, IAM_TYPES)).toEqual([
      plain("reads", "bucket"),
      instance("reads", "ranged", "1"),
      instance("connected", "fromParameter", "0", "uncounted"),
      instance("connected", "fromRangeOfParameter", "0", "uncounted"),
      instance("connected", "fromVariable", "2", "counted")
    ]);
  });

  it.each([
    { name: "a number", count: 2 },
    { name: "a range that starts after 0", count: "[length(range(3, 2))]" },
    { name: "an array variable", count: "[length(variables('two'))]" },
    {
      name: "an array literal with nested calls and quoted commas",
      count: "[length(createArray(concat('a,', 'b'), 'c,d'))]"
    }
  ])(
    "accepts a whole loop with every instance connected, sized by $name",
    ({ count }) => {
      const template = {
        variables: { two: ["a", "b"], text: "ab" },
        resources: {
          sized: {
            type: "Radius.Storage/objectStorage@2025-08-01-preview",
            copy: { name: "sized", count }
          },
          web: container(["sized"], {
            sized0: { source: "[reference(format('sized[{0}]', 0)).id]" },
            sized1: { source: "[reference(format('sized[{0}]', 1)).id]" }
          })
        }
      };

      expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([]);
    }
  );

  it.each([
    {
      name: "an empty array literal",
      count: "[length(createArray())]",
      missing: []
    },
    { name: "zero", count: 0, missing: [] },
    {
      name: "three, with two connected",
      count: "[length(range(0, 3))]",
      missing: [instance("web", "sized", "2", "counted")]
    },
    {
      name: "a parameter",
      count: "[length(parameters('names'))]",
      missing: [instance("web", "sized", "0", "uncounted")]
    },
    {
      name: "a variable that is not an array",
      count: "[length(variables('text'))]",
      missing: [instance("web", "sized", "0", "uncounted")]
    },
    {
      name: "a fractional number",
      count: 1.5,
      missing: [instance("web", "sized", "0", "uncounted")]
    },
    {
      name: "no count",
      count: undefined,
      missing: [instance("web", "sized", "0", "uncounted")]
    }
  ])("sizes a whole loop counted by $name", ({ count, missing }) => {
    const template = {
      variables: { text: "ab" },
      resources: {
        sized: {
          type: "Radius.Storage/objectStorage@2025-08-01-preview",
          copy: { name: "sized", count }
        },
        web: container(["sized"], {
          sized0: { source: "[reference(format('sized[{0}]', 0)).id]" },
          sized1: { source: "[reference(format('sized[{0}]', 1)).id]" }
        })
      }
    };

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual(missing);
  });

  describe("loop sizes", () => {
    const variables = {
      pair: ["a", "b"],
      text: "ab",
      keyed: { one: 1, two: 2 },
      escaped: "[[not an expression]",
      plain: "just text",
      selfish: "[variables('selfish')]",
      copy: [
        { name: "built", count: "[length(range(0, 3))]" },
        { name: "broken", count: "[parameters('n')]" },
        "not an entry"
      ]
    };

    function sized(count: unknown, connected: number) {
      return {
        variables,
        resources: {
          sized: {
            type: "Radius.Storage/objectStorage@2025-08-01-preview",
            copy: { name: "sized", count }
          },
          web: container(
            ["sized"],
            Object.fromEntries(
              Array.from({ length: connected }, (_, index) => [
                `sized${index}`,
                {
                  source: `[reference(format('sized[{0}]', ${index})).id]`
                }
              ])
            )
          )
        }
      };
    }

    it.each([
      { count: "[length(variables('built'))]", size: 3 },
      { count: "[length(range(-1, length(variables('pair'))))]", size: 2 },
      { count: "[length(items(variables('keyed')))]", size: 2 },
      {
        count: "[length(concat(variables('pair'), createArray('c')))]",
        size: 3
      },
      { count: "[length(take(variables('pair'), 1))]", size: 1 },
      { count: "[length(take(variables('pair'), -1))]", size: 0 },
      { count: "[length(skip(variables('pair'), 1))]", size: 1 },
      { count: "[length(skip(variables('pair'), -1))]", size: 2 },
      { count: "[ length( createArray( 'it''s, ok' , 'b' ) ) ]", size: 2 },
      { count: "[length(createArray())]", size: 0 },
      {
        count:
          "[length(flatten(createArray(variables('pair'), createArray('c'))))]",
        size: 3
      },
      { count: "[length(createArray(parameters('a'), 'b'))]", size: 2 }
    ])("sizes $count as $size", ({ count, size }) => {
      expect(missingAwsIamConnections(sized(count, size), IAM_TYPES)).toEqual(
        []
      );
      if (size > 0)
        expect(
          missingAwsIamConnections(sized(count, size - 1), IAM_TYPES)
        ).toEqual([instance("web", "sized", String(size - 1), "counted")]);
    });

    it.each([
      "[length(variables('broken'))]",
      "[length(variables('missing'))]",
      "[length(variables(1))]",
      "[length(variables('text'))]",
      "[length(variables('escaped'))]",
      "[length(variables('plain'))]",
      "[length(variables('selfish'))]",
      "[length(range(0))]",
      "[length(range(0, -1))]",
      "[length(range('a', 2))]",
      "[length(items(variables('pair')))]",
      "[length(concat(variables('pair'), 'c'))]",
      "[length(flatten(variables('pair')))]",
      "[length(flatten('ab'))]",
      "[length(union(variables('pair'), createArray('z')))]",
      "[length(take('ab', 1))]",
      "[length(skip(variables('pair'), 'x'))]",
      "[length(union(variables('pair'), variables('pair')))]",
      "[length(variables('pair').items)]",
      "[length(variables('pair')[0])]",
      "[length(createArray('a'",
      "[length(createArray('unterminated))]",
      "[length(createArray('a' 'b'))]",
      "[length(createArray(,))]",
      "[length(createArray('a')) extra]",
      "[length]",
      "[1.5]",
      "[-1]",
      "length(variables('pair'))",
      -1
    ])("treats %j as sized at deployment", (count) => {
      expect(missingAwsIamConnections(sized(count, 2), IAM_TYPES)).toEqual([
        instance("web", "sized", "0", "uncounted")
      ]);
    });

    it("reads variables when the template has a copy list that isn't one", () => {
      const template = sized("[length(variables('pair'))]", 2);
      template.variables = { ...variables, copy: "none" } as never;

      expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([]);
    });
  });

  it("names a connection to an instance whose index is an expression after the loop", () => {
    const template = model({
      web: container(["[format('buckets[{0}]', copyIndex())]"])
    });

    expect(missingAwsIamConnections(template, IAM_TYPES)).toEqual([
      instance("web", "buckets", "copyIndex()")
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
