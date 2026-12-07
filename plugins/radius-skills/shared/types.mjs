// Prints the Radius resource types of the radius Bicep extension that the
// model compiles against, or a card for each named type: its properties, which
// ones are required, read-only, or sensitive, and their types. Run it from the
// application's directory.
//
// Usage: node types.mjs                       lists the types
//        node types.mjs Radius.Compute/containers Radius.Data/redisCaches

import { typeCards } from "./radius-types.mjs";

const { status, output } = await typeCards(process.argv.slice(2));

console.log(output);
process.exitCode = status;
