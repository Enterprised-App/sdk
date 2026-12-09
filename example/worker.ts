import { createProject } from "../src/server.ts";
import * as functions from "./functions.ts";
import schema from "./schema.ts";

const { Project, worker } = createProject({ schema, functions });
export { Project };
export default worker;
