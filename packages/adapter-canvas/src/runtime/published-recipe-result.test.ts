import { describe, expect, it } from "vitest";
import { publishedRecipeResult } from "./published-recipe-result.js";

const reference = "br:ghcr.io/contoso/shop/recipes/widgets:v1";
const published = `Published recipe to ${reference}. Reference it from the recipe pack (Radius.Core/recipePacks) for the custom type.`;

describe("publishedRecipeResult", () => {
  it("says that the deploy can pull a package that GHCR serves without credentials", () => {
    expect(
      publishedRecipeResult(reference, {
        status: "pullable",
        reason: "GHCR served the manifest without credentials."
      })
    ).toBe(
      `${published} GHCR serves it without credentials, so the deploy can pull it.`
    );
  });

  it("names a refused package, gives the reason, and links to its settings page", () => {
    expect(
      publishedRecipeResult(reference, {
        status: "denied",
        reason: "GHCR refused an anonymous pull with HTTP 401."
      })
    ).toBe(
      `${published} The deploy cannot pull it yet, because the deploy pulls Recipes without credentials and GHCR refused an anonymous pull with HTTP 401. Before the app deploys, make the package ghcr.io/contoso/shop/recipes/widgets public: open https://github.com/users/contoso/packages/container/shop%2Frecipes%2Fwidgets/settings, and under Danger Zone choose Change visibility, then Public. Anyone can then pull the Recipe, and GitHub cannot make a public package private again. Tell the user this step.`
    );
  });

  it("says why visibility was not checked and does not ask for a change", () => {
    const result = publishedRecipeResult(reference, {
      status: "unknown",
      reason: "GHCR answered an anonymous pull with HTTP 503."
    });
    expect(result).toBe(
      `${published} Could not check whether the package is public, which the deploy needs because it pulls Recipes without credentials. GHCR answered an anonymous pull with HTTP 503.`
    );
    expect(result).not.toContain("Change visibility");
  });

  it("names the package of a digest target without the digest", () => {
    const digest = `sha256:${"1".repeat(64)}`;
    const result = publishedRecipeResult(
      `br:ghcr.io/contoso/shop/recipes/widgets@${digest}`,
      {
        status: "denied",
        reason: "GHCR refused an anonymous pull with HTTP 401."
      }
    );
    expect(result).toContain(
      "make the package ghcr.io/contoso/shop/recipes/widgets public: open https://github.com/users/contoso/packages/container/shop%2Frecipes%2Fwidgets/settings,"
    );
  });

  it.each([
    ["br:ghcr.io/contoso/shop:2.0.1", "shop"],
    [
      "br:ghcr.io/contoso/shop/recipes/widgets-aws:v1",
      "shop%2Frecipes%2Fwidgets-aws"
    ]
  ])("encodes the package name of %s in the settings link", (target, name) => {
    expect(
      publishedRecipeResult(target, {
        status: "denied",
        reason: "GHCR refused an anonymous pull with HTTP 403."
      })
    ).toContain(
      `https://github.com/users/contoso/packages/container/${name}/settings,`
    );
  });
});
