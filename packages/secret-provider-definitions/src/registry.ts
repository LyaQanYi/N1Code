import { makeSecretProviderDefinitionRegistry } from "@n1code/secret-provider-core/shared/definition";
import * as OnePassword from "@n1code/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
