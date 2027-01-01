// The Radius build AWS workflows install unless the environment sets
// RADIUS_RELEASE_OVERRIDE. No Radius release has the fix that keeps request
// secrets such as an RDS MasterUserPassword out of AWS responses
// (radius-project/radius#13465, merged as 0e23c089) or the aws-eks catalog
// entry (radius-project/radius#13542, merged as 15ca204a), so AWS uses edge
// while Azure and the shared setup-control-plane default stay on the release.
//
// Edge floats with Radius main. The commit pins only the installer, by its
// checksum, and the contrib catalog; the CLI and control-plane images are
// whatever edge is when the workflow runs. AWS launches on edge; after launch,
// #1130 replaces this with the first Radius release that has both commits.
export const AWS_RADIUS_RELEASE = {
  tag: "edge",
  commit: "15ca204ae62238ba6469a7adfaef44cd411a3159",
  checksum: "483ed038411c8550ef20a0ad06edfe79b41ae73f321d59f88fb06c67dbdb730f"
} as const;

// The Radius types that AWS app models compile against. v0.63 lacks the AWS
// outputs that radius-project/radius#14185 (28f7895b) added, such as `region` and
// `awsIamPolicy` on Radius.Storage/objectStorage and Radius.AI/models, and the
// Radius.AI/search `region` that radius-project/radius#14246 (a3741951) added, so
// a model that reads them needs Radius main's types. Modeling reads the generated
// definitions at `commit` and pins the edge Radius Bicep extension that Radius
// published from that commit by its digest, so the types do not float. To move
// it forward, take the digest of the current `edge` tag and the commit in its
// `org.opencontainers.image.revision` annotation; the live test checks that
// they agree. After launch, #1130 replaces this with the first release that
// has the types.
//
// show-radius-type.mjs loads this file directly, so it has no imports.
export const AWS_RADIUS_TYPES = {
  commit: "a3741951d90a1a902c09aebc5711f8b0a5b33d97",
  extension:
    "br:ghcr.io/radius-project/bicep-types-radius@sha256:fdeee25ff6b9b9feb41a96c338e520d482669069fa4c28669e2de3cf2c4da4f1"
} as const;

// The AWS Bicep extension that AWS Recipes compile against with `extension
// aws`. v0.63 lacks AWS types that the edge runtime deploys, such as
// AWS.SNS/PlatformApplication and AWS.Redshift/CustomDomainAssociation, so a
// Recipe that uses them fails with BCP029. Modeling pins the edge build that
// radius-project/bicep-types-aws published from `commit` by its digest. To move
// it forward, take the digest of the current `edge` tag and the commit in its
// `org.opencontainers.image.revision` annotation; the live test checks that
// they agree. #1130 replaces this with the first release that has the types.
export const AWS_BICEP_TYPES = {
  commit: "e668053d2ad30855777499fe9eacc67293b6f4e7",
  extension:
    "br:ghcr.io/radius-project/bicep-types-aws@sha256:7bbf0ed93e44612bd05c643e80e5ba3d997e1cb03f8c56ee34fea3ca450d6b44"
} as const;

// The single-line JSON the AWS workflow templates use as their
// RADIUS_RELEASE_OVERRIDE default.
export const AWS_RADIUS_RELEASE_OVERRIDE = JSON.stringify(AWS_RADIUS_RELEASE);
