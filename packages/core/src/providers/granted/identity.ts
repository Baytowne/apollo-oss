// The one place the shared-model relay's names live (release/public-manifest.json allows exactly these literals).
/** Plugin id of the built-in grantee provider. */
export const GRANTED_PLUGIN = "model-bayuniverse";
/** Provider id: a granted model is `<provider>/<the owner's model id>`. */
export const GRANTED_PROVIDER = "bayuniverse";
/** The relay's grantee routes, an OpenAI chat-completions base (`/models`, `/chat/completions`). */
export const GRANTED_BASE_URL = "https://bayuniverse.com/api/apollo/relay/v1";
/** The account sign-in the desktop app uses for the relay, as messages name it. */
export const GRANTED_SIGN_IN = "Bay ID";
