import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `enterprised dev` serves the backend on :8787; this app talks to it directly (CORS is open). Set VITE_API to use another backend.
export default defineConfig({ plugins: [react()] });
