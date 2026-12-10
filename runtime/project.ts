// The stock project runtime: no code of its own. Tables are defined as data (admin panel or MCP), and apps read them
// with the built-in _list and _get queries. Enterprised deploys this for every new project; `enterprised deploy`
// replaces it with the developer's own build of the same runtime plus their functions.
import { createProject } from "../src/server.ts";

const { Project, Relay, worker } = createProject({ schema: {}, functions: {} });
export { Project, Relay };
export default worker;
