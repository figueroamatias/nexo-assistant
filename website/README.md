# Nexo · public website

Static site with React, Vite, TypeScript and Tailwind CSS, independent from the backend: no shared dependencies, secrets or database connection. It hosts the landing page and the legal pages that Meta requires for a WhatsApp app: `/privacy`, `/terms` and `/data-deletion`, each with its own HTML file in the build.

```bash
cd website
npm ci
npm run dev
npm run check
```

Every `VITE_*` value ends up in the public bundle: never put keys there. The site needs no secrets.
