---
"radius": patch
---

**Fixed:** Deploying a model with a secret that needs a minimum length, an exact length, or a hex or base64 encoding no longer fails template validation. Deploy now generates each missing value to meet the parameter's `@minLength`, `@maxLength`, and the `format` and `bytes` in its `@metadata` (a base64 key must state `bytes`, the decoded size the app expects), and `radius-app-complete` states these rules when the app checks or decodes a key. When no generated value can meet a secure parameter's rules, deploy stops before it starts the workflow and says how to store a value yourself, and the model check reports the rule while the model is completed.

Deploy never replaces a stored value. If an earlier deploy already stored a value that is too short, delete that `RADIUS_PARAM_<NAME>` secret from the environment, then deploy again.
