import type { AnonymousPull } from "@radius-project/adapter-shared";

// The radius_publish_recipe result for a published br:ghcr.io/<path>:<tag>
// reference. A deploy pulls Recipes without credentials, so it cannot pull a
// Recipe from a private package.
export function publishedRecipeResult(
  reference: string,
  pull: AnonymousPull
): string {
  const published = `Published recipe to ${reference}. Reference it from the recipe pack (Radius.Core/recipePacks) for the custom type.`;
  switch (pull.status) {
    case "pullable":
      return `${published} GHCR serves it without credentials, so the deploy can pull it.`;
    case "denied": {
      // The target ends in :<tag> or @sha256:<digest>.
      const target = reference.replace(/^br:ghcr\.io\//iu, "");
      const path = target.slice(
        0,
        target.includes("@") ? target.indexOf("@") : target.lastIndexOf(":")
      );
      return `${published} The deploy cannot pull it yet, because the deploy pulls Recipes without credentials and ${pull.reason} Before the app deploys, make the package ghcr.io/${path} public: open ${packageSettingsUrl(path)}, and under Danger Zone choose Change visibility, then Public. Anyone can then pull the Recipe, and GitHub cannot make a public package private again. Tell the user this step.`;
    }
    case "unknown":
      return `${published} Could not check whether the package is public, which the deploy needs because it pulls Recipes without credentials. ${pull.reason}`;
  }
}

// GitHub names a container package by its path under the owner. It also routes
// this users/ path for a package that an organization owns.
function packageSettingsUrl(path: string): string {
  const [owner, ...name] = path.split("/");
  return `https://github.com/users/${owner}/packages/container/${encodeURIComponent(name.join("/"))}/settings`;
}
