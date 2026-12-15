---
"radius": patch
---

**Fixed:** A deploy now stops before changing anything when it asks for a different cloud than the environment was set up for, such as an Azure deploy to an AWS environment. Before, the deploy workflow ran the environment's own provider job with a model prepared for the other cloud. Deploy again with the environment's provider.
