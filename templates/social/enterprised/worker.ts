import { createProject } from "enterprised-sdk/server";
import * as functions from "./functions";
import schema from "./schema";

// Sign-in: on Enterprised the built-in email sign-in is used. Elsewhere, add `auth: { providers: [{ issuer, audience }] }` here.
const { Project, Relay, worker } = createProject({ schema, functions });
export { Project, Relay };
export default worker;
